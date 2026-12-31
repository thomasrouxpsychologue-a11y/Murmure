/**
 * Client: upload slices → server prepare → short idempotent part requests → stitch.
 */

import { canSplitWindow, Lanes, resumePlan, runWindows, type FinishedWindow, type PartWindow } from "./adaptive-parts";
import { apiFetch, isAuthSessionError } from "./api-fetch";
import { isAppleWebKit } from "./audio-file";
import {
  CHUNK_RETRY_BYTES,
  CLIENT_UPLOAD_BYTES,
  DIARIZE_PARALLEL,
  DIARIZE_STAGGER_MS,
  MIN_UPLOAD_BYTES,
  REQUEST_BUDGET_MS,
  SESSION_AUDIO_SECONDS,
  STREAM_AHEAD_BYTES,
  UPLOAD_PARALLEL,
  UPLOAD_PARALLEL_WEBKIT,
  WHOLE_COPY_BYTES,
} from "./audio-limits";
import {
  prepareClientWhisperParts,
  resliceParts,
  type ClientChunkProgress,
  type ClientChunkResult,
} from "./client-audio-chunk";
import { buildDiarizationResult, resultToTurns } from "./diarization-build";
import type { DiarizationResult, RawDiarizedSegment } from "./diarization-types";
import { turnsToMarkdown } from "./diarize-md";
import { GatewayError, readJsonResponse } from "./http-json";
import { effectiveSpeakerCount, parsePeople, vocabularyWithPeople, type ImportOptions } from "./import-options";
import type { Voice } from "./link-speakers";
import { guessAudioSeconds, ImportEta, SEED_PARTS } from "./import-eta";
import { nameSpeakers } from "./name-speakers";
import { stitchPieces, type Piece } from "./stitch";
import { assemblePieces } from "./long-assembly";
import { holdSpeakerCount } from "./speaker-lock";
import { dropSlices, dropSpool, keepOnDevice, loadSlice, spoolOf } from "./slice-store";
import { fingerprintOf, forgetImport, pendingImport, rememberImport, updateImport, type PendingImport } from "./import-store";
import { watchPage, type PageWatch } from "./page-lifecycle";
import type { VoiceWindow } from "./turn-refinement";
import { backoff, isDocumentHidden, isRetryableStatus, isTransientNetworkError, sleep, waitUntilVisible } from "./transient-network";

export type DiarizeEngine = "precision" | "openai";
export type GatewayParts = ClientChunkResult & {
  /** Audio already staged from Plaud. The browser holds no file. */
  remote?: { uploadId: string; chunkTotal: number; sliceBytes: number; size: number };
};

const STAGE_TIMEOUT_MS = 45_000;
const RUN_TIMEOUT_MS = 50_000;
const PART_TIMEOUT_MS = 50_000;
/** Attempts per request in a long import, where giving up loses hours of work. */
const LONG_ATTEMPTS = 12;
/** Requests spent opening a large file before the server is asked to finish in one go. */
const MAX_OPEN_WAITS = 12;

type ApiResponse = {
  ok?: boolean;
  error?: string;
  detail?: string;
  retryable?: boolean;
  code?: string;
  alone?: boolean;
  prepared?: boolean;
  prepareStep?: number;
  preparedSec?: number;
  wait?: boolean;
  partCount?: number;
  durationSec?: number;
  partStartsSec?: number[];
  overlapSec?: number;
  offsetSec?: number;
  lengthSec?: number;
  raw?: RawDiarizedSegment[];
  voices?: Record<string, Voice>;
  windows?: VoiceWindow[];
  method?: string;
  precision?: boolean;
  deferred?: boolean;
  diarizeMs?: number;
  budgetMs?: number;
  resumeMs?: number;
  ready?: boolean;
  need?: number;
  whole?: boolean;
  found?: boolean;
  saved?: boolean;
  speakerCount?: number | null;
  guessed?: boolean;
  state?: ImportState;
  progress?: ApiResponse | null;
  done?: (PartWindow & { engine: DiarizeEngine; part: ApiResponse })[];
  next?: string | null;
};

type ImportState = { chunkTotal: number; staged: number[]; uploaded: boolean; streamed: boolean };

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
    readonly code?: string,
    readonly alone = false,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function ensureGatewayParts(
  blob: Blob,
  fileName: string,
  partBytes = CLIENT_UPLOAD_BYTES,
  onProgress?: ClientChunkProgress,
  signal?: AbortSignal,
): Promise<GatewayParts> {
  return prepareClientWhisperParts(blob, fileName, { partBytes, onProgress, signal });
}

export function newImportId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `audio_${crypto.randomUUID().replace(/-/g, "")}`;
  }
  return `audio_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function statusOf(err: unknown): number {
  return err instanceof ApiError || err instanceof GatewayError ? err.status : 0;
}

function retryable(err: unknown): boolean {
  if (isAuthSessionError(err)) return false;
  if (err instanceof ApiError) return err.retryable;
  return isTransientNetworkError(err);
}

function isSlow(err: unknown): boolean {
  if (err instanceof ApiError) return err.code === "slow";
  if (err instanceof GatewayError) return err.status === 502 || err.status === 504 || err.status === 524;
  return err instanceof Error && err.name === "TimeoutError";
}

async function postOnce(
  fields: Record<string, string | number>,
  audio: File | null,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ApiResponse> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  if (audio) form.append("audio", audio, audio.name);
  const res = await apiFetch("/api/diarize-audio", { method: "POST", body: form, timeoutMs, signal });
  const copy = res.status === 401 || res.status === 403 ? res.clone() : null;
  let json: ApiResponse;
  try {
    json = await readJsonResponse<ApiResponse>(res, "Diarisation audio impossible");
  } catch (err) {
    if (err instanceof Error && isAuthSessionError(err)) {
      const reason = await copy?.json().then((b: { reason?: unknown }) => b?.reason, () => undefined);
      authStatus.set(err, `HTTP ${res.status}${typeof reason === "string" ? ` ${reason.slice(0, 30)}` : ""}`);
    }
    throw err;
  }
  if (!res.ok) {
    throw new ApiError(
      json.error || json.detail || `Diarisation audio impossible (${res.status}).`,
      res.status,
      json.retryable ?? isRetryableStatus(res.status),
      json.code,
      json.alone === true,
    );
  }
  return json;
}

const authStatus = new WeakMap<Error, string>();

const STEP_NAMES: Record<string, string> = {
  stage: "envoi",
  run: "préparation",
  refs: "préparation",
  count: "repérage",
  part: "transcription",
  resume: "reprise",
};

/** Name the failing step and status, so a screenshot of the error identifies it. */
export function describeFailure(err: unknown, fields: Record<string, string | number>, attempts: number): string {
  const phase = String(fields.phase);
  const step = STEP_NAMES[phase] ?? phase;
  const where = phase === "run" || phase === "refs" || phase === "count" || phase === "resume" ? step : `${step} ${Number(fields.chunkIndex ?? 0) + 1}/${fields.chunkTotal}`;
  const status = statusOf(err);
  const what = status
    ? `HTTP ${status}${err instanceof ApiError && err.code ? ` ${err.code}` : ""}`
    : isAuthSessionError(err)
      ? ((err instanceof Error && authStatus.get(err)) || "session")
      : err instanceof Error && err.name === "TimeoutError"
        ? "délai dépassé"
        : "réseau";
  const tries = attempts > 1 ? `, ${attempts} essais` : "";
  const message = err instanceof Error ? err.message : String(err);
  return `${message} [${where} · ${what}${tries}]`;
}

function tagFailure(err: unknown, fields: Record<string, string | number>, attempts: number): unknown {
  const message = describeFailure(err, fields, attempts);
  const keep = retryable(err) || isAuthSessionError(err);
  // Transcription can go on once credits are added or the service is repaired.
  const later = err instanceof ApiError && fields.phase === "part" && err.status >= 500 && err.status !== 507;
  let out = new Error(message);
  if (err instanceof Error) {
    try {
      err.message = message;
      if (err.message === message) out = err;
    } catch {
      /* read-only message */
    }
  }
  if (keep || later) resumable.set(out, keep ? "auto" : "manual");
  return out;
}

const resumable = new WeakMap<Error, "auto" | "manual">();
const halted = new WeakSet<Error>();

/** The user pressed Arrêter. Progress already on the server is kept. */
export function userStopError(): Error {
  const err = new Error("Traitement arrêté.");
  err.name = "AbortError";
  resumable.set(err, "manual");
  halted.add(err);
  return err;
}

export function isUserStop(err: unknown): boolean {
  return err instanceof Error && halted.has(err);
}

export function throwIfStopped(signal?: AbortSignal): void {
  if (signal?.aborted) throw userStopError();
}

/** Whether an import stopped by `err` kept its progress: "auto" carries on by itself, "manual" waits for the user. */
export function canResume(err: unknown): "auto" | "manual" | null {
  return (err instanceof Error && resumable.get(err)) || null;
}

/** Whether `err` says the server's temporary storage is taken by other work and may free up later. */
export function isRoomMissing(err: unknown): boolean {
  return err instanceof ApiError && (err.code === "database_full" || (err.code === "staging_full" && !err.alone));
}

function untilAborted(wait: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return wait;
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", done, { once: true });
    void wait.then(done);
  });
}

/** One request that also ends when the page comes back from a long freeze. */
async function postWatched(fields: Record<string, string | number>, audio: File | null, timeoutMs: number, signal?: AbortSignal, page?: PageWatch) {
  if (!page) return postOnce(fields, audio, timeoutMs, signal);
  const ac = new AbortController();
  const abort = () => ac.abort();
  const sources = [page.stale(), ...(signal ? [signal] : [])];
  for (const s of sources) s.addEventListener("abort", abort, { once: true });
  try {
    return await postOnce(fields, audio, timeoutMs, ac.signal);
  } finally {
    for (const s of sources) s.removeEventListener("abort", abort);
  }
}

async function post(
  fields: Record<string, string | number>,
  audio: File | null,
  timeoutMs: number,
  onProgress?: (msg: string) => void,
  opts: {
    maxAttempts?: number;
    long?: boolean;
    stopOn?: (err: unknown, attempt: number) => boolean;
    onRetry?: (err: unknown) => void;
    signal?: AbortSignal;
    page?: PageWatch;
  } = {},
): Promise<ApiResponse> {
  const maxAttempts = opts.long ? LONG_ATTEMPTS : (opts.maxAttempts ?? 6);
  let free = 0;
  for (let attempt = 1; ; attempt++) {
    if (opts.signal?.aborted) throw userStopError();
    const epoch = opts.page?.epoch() ?? 0;
    try {
      return await postWatched(fields, audio, timeoutMs, opts.signal, opts.page);
    } catch (err) {
      if (opts.signal?.aborted) throw userStopError();
      // A request cut by a locked screen or a hidden page costs no attempt.
      if (opts.page && !statusOf(err) && retryable(err) && free < 20 && opts.page.interrupted(epoch)) {
        free += 1;
        attempt -= 1;
        if (isDocumentHidden()) onProgress?.("Écran verrouillé — reprise au déverrouillage…");
        await untilAborted(waitUntilVisible().then(() => sleep(500)), opts.signal);
        if (opts.signal?.aborted) throw userStopError();
        continue;
      }
      // Rate limits reset per minute, so wait those out longer.
      const limit = statusOf(err) === 429 ? Math.max(maxAttempts + (opts.long ? 8 : 0), 10) : maxAttempts;
      if (!retryable(err) || attempt >= limit || opts.stopOn?.(err, attempt)) {
        throw tagFailure(err, fields, attempt);
      }
      if (!isDocumentHidden()) opts.onRetry?.(err);
      onProgress?.(
        isDocumentHidden()
          ? "Écran verrouillé — reprise au déverrouillage…"
          : `Connexion instable — nouvel essai ${attempt + 1}/${limit}…`,
      );
      await untilAborted(backoff(attempt, statusOf(err) === 429 ? 3_000 : 700), opts.signal);
      if (opts.signal?.aborted) throw userStopError();
    }
  }
}

export { stitchPieces };

/** Run items in parallel; the first failure stops the others before it is thrown. */
async function mapPool<T>(items: T[], lanes: () => number, fn: (item: T) => Promise<void>, stop: AbortController) {
  let next = 0;
  let failure: { err: unknown } | null = null;
  await Promise.all(
    Array.from({ length: Math.min(lanes(), items.length) }, async (_, lane) => {
      while (!failure && next < items.length && lane < lanes()) {
        const item = items[next++]!;
        try {
          await fn(item);
        } catch (err) {
          failure ??= { err };
          stop.abort();
        }
      }
    }),
  );
  if (failure) throw (failure as { err: unknown }).err;
}

type Callbacks = {
  onProgress?: (msg: string) => void;
  onRemaining?: (ms: number | null) => void;
  /** Says what an interrupted import already had done. */
  onResume?: (detail: string) => void;
  /** Remember the import and leave it on the server until `releaseImport`. */
  keepUntilSaved?: boolean;
  /** The caller owns the device copy behind the slices and frees it itself. */
  retainSlices?: boolean;
  /** Keep the slices when the server has no room, so the file can wait. */
  keepForRoom?: boolean;
  /** Arrêter: abort in-flight requests and keep progress. */
  signal?: AbortSignal;
};

/** An unfinished import as the server knows it. */
export type ResumePoint = {
  job: PendingImport;
  /** Null when no slice reached the server. */
  state: ImportState | null;
  progress: ApiResponse | null;
  done: NonNullable<ApiResponse["done"]>;
  next: string | null;
};

export async function findImport(job: PendingImport, signal?: AbortSignal): Promise<{ point: ResumePoint | null; saved: boolean }> {
  const data = await post({ uploadId: job.uploadId, phase: "resume" }, null, RUN_TIMEOUT_MS, undefined, { maxAttempts: 4, signal });
  if (data.saved) return { point: null, saved: true };
  if (!data.found || !data.state) return { point: null, saved: false };
  return { point: { job, state: data.state, progress: data.progress ?? null, done: data.done ?? [], next: data.next ?? null }, saved: false };
}

/** Free an import on the server and forget it here. */
export function releaseImport(uploadId: string): void {
  forgetImport(uploadId);
  void postOnce({ uploadId, phase: "done" }, null, 10_000).catch(() => undefined);
}

const minutes = (sec: number) => (sec < 3600 ? `${Math.max(1, Math.round(sec / 60))} min` : `${Math.floor(sec / 3600)} h ${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}`);

export async function diarizeServerMp3Parts(opts: Callbacks & {
  parts: File[];
  title: string;
  engine: DiarizeEngine;
  originalName?: string;
  originalMime?: string;
  options?: ImportOptions;
  streamed?: boolean;
  uploadId?: string;
  resume?: ResumePoint;
  /** Plaud: the server already holds the slices, or fetches the missing ones. */
  remote?: { uploadId: string; chunkTotal: number; sliceBytes: number; size: number };
}): Promise<{ result: DiarizationResult; markdown: string; method: string; precision: boolean; uploadId: string; uploadParts: number }> {
  const again = opts.resume;
  const createdAt = again?.job.createdAt ?? new Date().toISOString();
  const uploadId = again?.job.uploadId ?? opts.remote?.uploadId ?? opts.uploadId ?? newImportId();
  const title = again?.job.title ?? opts.title;
  const options = opts.options ?? again?.job.options;
  const uploadName = again?.job.uploadName || opts.originalName || "audio.bin";
  const uploadMime = again?.job.uploadMime ?? opts.originalMime ?? "";
  const total = again?.job.chunkTotal ?? opts.remote?.chunkTotal ?? opts.parts.length;
  if (!total) throw new Error("Aucun morceau audio à envoyer.");
  const size = again?.job.size ?? opts.remote?.size ?? opts.parts.reduce((n, p) => n + p.size, 0);
  const sliceBytes = again?.job.sliceBytes ?? opts.remote?.sliceBytes ?? opts.parts[0]!.size;
  const streamed = again?.job.streamed ?? Boolean(opts.streamed);
  const known = again?.state ?? null;
  const stop = new AbortController();
  const signal = stop.signal;
  const halt = () => stop.abort();
  if (opts.signal?.aborted) stop.abort();
  else opts.signal?.addEventListener("abort", halt, { once: true });
  let shown = "";
  const progress = (msg: string) => {
    if (signal.aborted) return;
    if (!msg.startsWith("Écran verrouillé")) shown = msg;
    opts.onProgress?.(msg);
  };
  const page = watchPage(() => {
    opts.onResume?.("");
    if (shown) progress(shown);
  });
  const retry = { signal, page };
  let engine = opts.engine;
  const base = () => ({
    uploadId,
    engine,
    originalName: uploadName,
    originalMime: uploadMime,
  });
  const feeding: Record<string, number> = streamed ? { streamSize: size, streamSlice: sliceBytes } : {};
  const people = parsePeople(options?.people);
  const speakerCount = effectiveSpeakerCount(options?.speakerCount, people);
  const vocabulary = vocabularyWithPeople(options?.vocabulary ?? [], people).join(", ");
  const hints = { ...(speakerCount ? { speakerCount } : {}), ...(vocabulary ? { vocabulary } : {}) };
  const uploadParallel = isAppleWebKit() ? UPLOAD_PARALLEL_WEBKIT : UPLOAD_PARALLEL;
  let uploadLanes = uploadParallel;
  const heavy = size > WHOLE_COPY_BYTES;
  const stage = async (i: number) => {
    if (opts.remote) {
      const { feedPlaudSlice } = await import("./plaud-client");
      await feedPlaudSlice(opts.remote.uploadId, i, opts.signal);
      return;
    }
    const part = opts.parts[i];
    if (!part) throw new Error("Le fichier n’est plus disponible. Réimportez-le. [envoi · fichier absent]");
    return post({ ...base(), ...feeding, phase: "stage", chunkIndex: i, chunkTotal: total }, await loadSlice(part), STAGE_TIMEOUT_MS, progress, {
      ...retry,
      long: heavy,
      // An unsteady connection carries on one slice at a time.
      onRetry: () => (uploadLanes = 1),
    });
  };

  // The optional GPU sidecar keeps its earlier pace.
  const partParallel = engine === "precision" ? 3 : DIARIZE_PARALLEL;
  const head = opts.parts[0] ? new Uint8Array(await opts.parts[0].arrayBuffer()) : new Uint8Array(0);
  const eta = new ImportEta(total, guessAudioSeconds(head, size), uploadParallel, partParallel);
  const report = () => {
    if (!signal.aborted) opts.onRemaining?.(eta.remainingMs() || null);
  };

  let keep = false;
  let spared = false;
  let uploaded = Boolean(known?.uploaded) || Boolean(opts.remote && !streamed);
  try {
    throwIfStopped(opts.signal);
    if (opts.keepUntilSaved) {
      rememberImport({
        uploadId,
        title,
        createdAt,
        engine,
        options: options ?? {},
        uploadName,
        uploadMime,
        chunkTotal: total,
        sliceBytes,
        size,
        streamed,
        fingerprint: again?.job.fingerprint ?? (await fingerprintOf(opts.parts)),
        spool: opts.retainSlices ? undefined : (spoolOf(opts.parts) ?? again?.job.spool),
        at: Date.now(),
      });
      if (!opts.retainSlices && again?.job.spool && spoolOf(opts.parts) && again.job.spool !== spoolOf(opts.parts)) void dropSpool(again.job.spool);
      // A copy on the device lets a reloaded page finish the upload by itself.
      if (!opts.retainSlices && total > 1 && !uploaded && opts.parts.length && !pendingImport(uploadId)?.spool) {
        void keepOnDevice(opts.parts).then((spool) => {
          if (!spool) return;
          if (uploaded || !pendingImport(uploadId)) void dropSpool(spool);
          else updateImport(uploadId, { spool });
        });
      }
    }

    // Slices an earlier run already sent.
    const had = new Uint8Array(total);
    const ranges = known?.staged ?? [];
    for (let k = 0; k + 1 < ranges.length; k += 2) had.fill(1, ranges[k], ranges[k + 1]);
    let sent = had.reduce((n, v) => n + v, 0);
    eta.slicesSkipped(sent);
    if (sent && !again?.progress) opts.onResume?.(`${sent}/${total} morceaux déjà envoyés`);

    const uploadOne = async (i: number) => {
      await stage(i);
      if (!had[i]) sent += 1;
      had[i] = 1;
      eta.sliceDone();
      progress(`Envoi audio ${sent}/${total}…`);
      report();
    };
    const ahead = Math.max(1, Math.floor(STREAM_AHEAD_BYTES / sliceBytes));
    const upload = async (from: number, to: number) => {
      const todo: number[] = [];
      for (let i = from; i < Math.min(total, to); i++) if (!had[i]) todo.push(i);
      if (!todo.length) return;
      progress(`Envoi audio ${sent}/${total}…`);
      // The first slice opens the import on the server.
      if (todo[0] === 0) await uploadOne(todo.shift()!);
      await mapPool(todo, () => uploadLanes, uploadOne, stop);
    };
    const allSent = () => {
      uploaded = true;
      const spool = opts.keepUntilSaved ? pendingImport(uploadId)?.spool : undefined;
      if (spool) {
        updateImport(uploadId, { spool: undefined });
        void dropSpool(spool);
      }
    };

    // Upload every slice, then prepare separately so each request stays short.
    if (!uploaded && total > 1) {
      if (streamed) {
        let first = 0;
        while (first < total && had[first]) first++;
        await upload(first, first + ahead);
      } else {
        await upload(0, total);
        allSent();
      }
    } else if (total > 1) allSent();

    eta.startPrepare(Date.now(), again?.progress?.preparedSec ?? 0);
    if (!again?.progress?.prepared) progress("Conversion audio sur le serveur…");
    let prepared: ApiResponse | null = again?.progress?.prepared ? again.progress : null;
    // A large file may take several requests to open on the server.
    let waits = 0;
    const opening = (): Record<string, number> => (heavy && waits < MAX_OPEN_WAITS ? { wait: 1 } : {});
    const run = (step?: number, audio: File | null = null, maxAttempts = 8) =>
      post({ ...base(), ...feeding, phase: "run", chunkIndex: 0, chunkTotal: total, ...(step != null ? { prepareStep: step } : {}), ...opening() }, audio, RUN_TIMEOUT_MS, progress, { maxAttempts, ...retry });
    const opened = async (r: ApiResponse, step: number) => {
      while (r.wait && !r.prepared) {
        waits++;
        progress("Ouverture du fichier sur le serveur…");
        r = await run(step);
      }
      waits = 0;
      return r;
    };
    const start = again?.progress?.prepareStep;
    for (let repair = 0; repair < 4 && !prepared; repair++) {
      try {
        prepared = await run(start, total === 1 && opts.parts[0] ? await loadSlice(opts.parts[0]) : null, heavy ? 8 : 4);
      } catch (err) {
        const missing = err instanceof ApiError ? err.code?.match(/^missing:(\d+)$/) : null;
        if (!missing) throw err;
        await stage(Number(missing[1]));
      }
    }
    if (prepared?.wait) prepared = await opened(prepared, start ?? 0);
    // Long recordings are converted a few minutes per request.
    let fed = -1;
    while (prepared && !prepared.prepared && (prepared.prepareStep || prepared.need != null)) {
      const step = prepared.prepareStep ?? 0;
      if (prepared.need != null) {
        if (prepared.need === fed && !prepared.whole) break;
        fed = prepared.need;
        await upload(prepared.need, prepared.whole ? total : prepared.need + ahead);
        prepared = await opened(await run(step), step);
        continue;
      }
      eta.prepareStepDone(prepared.preparedSec ?? 0);
      report();
      const minutesDone = Math.round((prepared.preparedSec ?? 0) / 60);
      progress(`Conversion audio sur le serveur · ${minutesDone} min prêtes…`);
      prepared = await run(step, null, heavy || (prepared.preparedSec ?? 0) > SESSION_AUDIO_SECONDS ? 8 : 4);
      if (prepared.wait) prepared = await opened(prepared, step);
      if (!prepared.prepared && prepared.prepareStep === step && prepared.need == null) break;
    }
    const partCount = prepared?.partCount || 0;
    if (!prepared?.prepared || partCount < 1 || !(prepared.durationSec! > 0)) {
      throw new Error("Préparation audio incomplète. Réimportez le fichier. [préparation · incomplète]");
    }
    if (!uploaded) allSent();

    eta.startTranscribe(partCount, prepared.durationSec ?? 0);
    report();

    const pieces: Piece[] = [];
    let method = "gpt-4o-transcribe-diarize";
    let precision = false;
    let done = 0;
    const durationSec = prepared.durationSec ?? 0;
    const durationMs = Math.round(durationSec * 1000);
    const long = durationSec > SESSION_AUDIO_SECONDS;
    const starts = prepared.partStartsSec ?? [0];
    let busyMs = 0;
    let calls = 0;
    const lanes = new Lanes(partParallel);
    const onRetry = (err: unknown) => {
      if (statusOf(err) === 429) lanes.ease(3_000);
      else if (err instanceof GatewayError || statusOf(err) === 503) lanes.ease();
    };
    const take = (data: ApiResponse) => {
      pieces.push({ offset: data.offsetSec ?? 0, length: data.lengthSec ?? 0, raw: data.raw ?? [], voices: data.voices, windows: data.windows });
      method = data.method || method;
      precision = precision || Boolean(data.precision);
    };
    const count = (coveredSec: number) => {
      done = Math.min(partCount, Math.floor((coveredSec / durationSec) * partCount + 0.01));
      progress(`Diarisation ${done}/${partCount}…`);
    };

    // Parts an earlier run finished come back from the server.
    const earlier: FinishedWindow<ApiResponse & { lengthSec: number }>[] = [];
    const collect = (list: ResumePoint["done"]) => {
      for (const { engine: e, part, ...w } of list) {
        if (e === "openai") engine = "openai";
        earlier.push({ w, r: { ...part, lengthSec: part.lengthSec ?? 0 } });
      }
    };
    collect(again?.done ?? []);
    for (let after = again?.next; after; ) {
      progress(`Récupération de la progression · ${earlier.length} passages…`);
      const more = await post({ uploadId, phase: "resume", after }, null, RUN_TIMEOUT_MS, progress, { ...retry, long: true });
      collect(more.done ?? []);
      after = more.next;
    }
    const plan = resumePlan(earlier, durationMs);
    for (const d of plan.kept) take(d.r);
    if (plan.kept.length) opts.onResume?.(`${minutes(plan.covered)} déjà transcrites`);
    else if (again?.state) opts.onResume?.(again.progress?.preparedSec ? `${minutes(again.progress.preparedSec)} déjà converties` : "");

    count(plan.covered);

    // With voice references chosen up front, every part can start at once.
    let seed = SEED_PARTS;
    if (engine === "openai" && partCount > 1 && (plan.rest || plan.gaps.length)) {
      progress("Repérage des voix…");
      try {
        const refs = await post({ ...base(), phase: "refs", ...hints }, null, PART_TIMEOUT_MS, progress, { maxAttempts: 2, ...retry });
        if (refs.ready) seed = 0;
      } catch (err) {
        if (signal.aborted || isAuthSessionError(err)) throw signal.aborted && opts.signal?.aborted ? userStopError() : err;
        if (err instanceof ApiError && (err.code === "database_full" || err.code === "staging_full")) throw err;
      }
      count(plan.covered);
    }
    eta.seedParts = seed;

    const send = async (w: PartWindow) => {
      let chunkIndex = 0;
      while (chunkIndex + 1 < starts.length && starts[chunkIndex + 1]! * 1000 <= w.fromMs) chunkIndex++;
      const fields = () => ({
        ...base(),
        phase: "part",
        chunkIndex,
        chunkTotal: partCount,
        fromMs: w.fromMs,
        ...(w.toMs != null ? { toMs: w.toMs } : {}),
        ...(w.exactFrom ? { exactFrom: 1 } : {}),
        ...hints,
      });
      const spanSec = ((w.toMs ?? durationSec * 1000) - w.fromMs) / 1000;
      // A call the host cut off is shortened too; the app's own "slow" here means the piece is already minimal.
      const cutByHost = (err: unknown) => !(err instanceof ApiError) && isSlow(err) && canSplitWindow(spanSec);
      const stopOn = (err: unknown) => (err instanceof ApiError && err.code === "fallback") || cutByHost(err);
      const began = Date.now();
      let data: ApiResponse;
      try {
        try {
          data = await post(fields(), null, PART_TIMEOUT_MS, progress, { stopOn, onRetry, ...retry, long });
        } catch (err) {
          if (!(err instanceof ApiError && err.code === "fallback")) throw err;
          engine = "openai";
          progress("Précision indisponible — diarisation OpenAI (secours)…");
          data = await post(fields(), null, PART_TIMEOUT_MS, progress, { stopOn, onRetry, ...retry, long });
        }
      } catch (err) {
        if (signal.aborted || !cutByHost(err)) throw signal.aborted && opts.signal?.aborted ? userStopError() : err;
        lanes.ease();
        data = { deferred: true, lengthSec: spanSec, diarizeMs: REQUEST_BUDGET_MS };
      }
      busyMs += Date.now() - began;
      return { ...data, lengthSec: data.lengthSec ?? 0 };
    };
    await runWindows({
      durationMs,
      parallel: partParallel,
      lanes,
      seed,
      staggerMs: DIARIZE_STAGGER_MS,
      done: plan.kept,
      send,
      onResult: (_w, data) => take(data),
      onSplit: () => progress("OpenAI répond lentement — découpe plus fine…"),
      onCovered: (coveredSec) => {
        calls += 1;
        eta.covered(coveredSec, busyMs, calls, Date.now(), plan.covered);
        count(coveredSec);
        report();
      },
      onFailure: () => stop.abort(),
      signal,
    });

    if (long) {
      progress("Assemblage des voix…");
      await new Promise((r) => setTimeout(r, 50));
      throwIfStopped(opts.signal);
    }
    let raw = assemblePieces(pieces, speakerCount);
    if (options?.speakerLock && speakerCount) raw = holdSpeakerCount(raw, speakerCount);
    if (!raw.length) {
      throw new Error(
        "Aucune parole détectée (fichier trop court, silence, ou séance trop bruitée). Réessayez avec un autre enregistrement. [assemblage · vide]",
      );
    }
    let result = buildDiarizationResult({ title, createdAt, method, raw });
    if (people.length) {
      try {
        result = nameSpeakers(result, { people, count: speakerCount, inOrder: options?.peopleInOrder });
      } catch {
        // Names are a help: never lose a finished import over them.
        result = { ...result, people };
      }
    }
    const turns = resultToTurns(result).map((t) => ({ speaker: t.speaker, text: t.text }));
    keep = Boolean(opts.keepUntilSaved);
    return {
      result,
      markdown: turnsToMarkdown({ title, createdAt, turns }),
      method: result.method,
      precision,
      uploadId,
      uploadParts: total,
    };
  } catch (err) {
    const stopped = Boolean(opts.signal?.aborted) || isUserStop(err);
    const kept = stopped ? userStopError() : err;
    const how = opts.keepUntilSaved ? canResume(kept) : null;
    keep = Boolean(how);
    spared = Boolean(opts.keepUntilSaved && opts.keepForRoom && isRoomMissing(err) && spoolOf(opts.parts) && pendingImport(uploadId)?.spool === spoolOf(opts.parts));
    if (how) updateImport(uploadId, { held: how === "manual", engine });
    throw kept;
  } finally {
    opts.signal?.removeEventListener("abort", halt);
    stop.abort();
    page.stop();
    if (!keep) {
      if (spared) updateImport(uploadId, { spool: undefined });
      if (opts.keepUntilSaved) releaseImport(uploadId);
      else void postOnce({ ...base(), phase: "done" }, null, 10_000).catch(() => undefined);
    }
  }
}

export async function diarizePartsParallel(opts: Callbacks & {
  gateway: GatewayParts;
  /** Called with the id of each attempt before it starts. */
  onStart?: (uploadId: string, parts: File[]) => Promise<void>;
  title: string;
  engine: DiarizeEngine;
  options?: ImportOptions;
  /** Reuse an upload already prepared for the speaker-count proposal. */
  uploadId?: string;
  resume?: ResumePoint;
}) {
  let parts = opts.gateway.parts;
  for (const size of [CHUNK_RETRY_BYTES, MIN_UPLOAD_BYTES, 0]) {
    const uploadId = opts.uploadId ?? newImportId();
    try {
      await opts.onStart?.(uploadId, parts);
      const out = await diarizeServerMp3Parts({
        parts,
        title: opts.title,
        engine: opts.engine,
        onProgress: opts.onProgress,
        onResume: opts.onResume,
        keepUntilSaved: opts.keepUntilSaved,
        retainSlices: opts.retainSlices,
        keepForRoom: opts.keepForRoom,
        signal: opts.signal,
        streamed: opts.gateway.streamed,
        uploadId: opts.gateway.remote?.uploadId ?? uploadId,
        remote: opts.gateway.remote,
        resume: opts.resume,
        options: opts.options,
        onRemaining: opts.onRemaining,
        originalName: opts.gateway.uploadName,
        originalMime: opts.gateway.uploadMime,
      });
      if (!opts.retainSlices) void dropSlices(parts);
      return out;
    } catch (err) {
      if (opts.uploadId || statusOf(err) !== 413 || !size) {
        // After a lost session or a passing failure the same slices are sent again.
        if (!opts.retainSlices && !(opts.keepForRoom && isRoomMissing(err)) && !isAuthSessionError(err) && !(opts.keepUntilSaved && canResume(err)) && !isUserStop(err)) void dropSlices(parts);
        throw err;
      }
      opts.onRemaining?.(null);
      opts.onProgress?.("Envoi refusé (413) — nouvel essai avec des morceaux plus petits…");
      parts = await resliceParts(parts, size);
    }
  }
  throw new Error("Envoi audio impossible.");
}

/**
 * Upload and prepare a file, then ask the server how many voices it hears.
 * The prepared import stays on the server so diarization can reuse it.
 */
export async function prepareAndPropose(opts: {
  gateway: GatewayParts;
  title: string;
  engine: DiarizeEngine;
  signal?: AbortSignal;
  onProgress?: (msg: string) => void;
}): Promise<{ uploadId: string; speakerCount: number | null }> {
  const remote = opts.gateway.remote;
  const uploadId = remote?.uploadId ?? newImportId();
  const parts = opts.gateway.parts;
  const total = remote?.chunkTotal ?? parts.length;
  if (!total) throw new Error("Aucun morceau audio à envoyer.");
  const size = remote?.size ?? parts.reduce((n, p) => n + p.size, 0);
  const streamed = Boolean(opts.gateway.streamed);
  const uploadName = opts.gateway.uploadName || "audio.bin";
  const uploadMime = opts.gateway.uploadMime ?? "";
  const page = watchPage(() => undefined);
  const retry = { signal: opts.signal, page };
  const progress = (msg: string) => {
    if (!opts.signal?.aborted) opts.onProgress?.(msg);
  };
  const base = () => ({ uploadId, engine: opts.engine, originalName: uploadName, originalMime: uploadMime });
  const feeding: Record<string, number> = streamed ? { streamSize: size, streamSlice: remote?.sliceBytes ?? parts[0]!.size } : {};
  const lanes = () => (isAppleWebKit() ? UPLOAD_PARALLEL_WEBKIT : UPLOAD_PARALLEL);
  const heavy = size > WHOLE_COPY_BYTES;
  rememberImport({
    uploadId,
    title: opts.title,
    createdAt: new Date().toISOString(),
    engine: opts.engine,
    options: {},
    uploadName,
    uploadMime,
    chunkTotal: total,
    sliceBytes: remote?.sliceBytes ?? parts[0]!.size,
    size,
    streamed,
    fingerprint: remote ? `plaud:${uploadId}` : await fingerprintOf(parts),
    at: Date.now(),
  });
  const stage = async (i: number) => {
    throwIfStopped(opts.signal);
    if (remote) {
      const { feedPlaudSlice } = await import("./plaud-client");
      await feedPlaudSlice(remote.uploadId, i, opts.signal);
      return;
    }
    await post({ ...base(), ...feeding, phase: "stage", chunkIndex: i, chunkTotal: total }, await loadSlice(parts[i]!), STAGE_TIMEOUT_MS, progress, { ...retry, long: heavy });
  };
  try {
    throwIfStopped(opts.signal);
    if (remote) {
      progress(streamed ? "Préparation de l’enregistrement Plaud…" : "Enregistrement Plaud déjà reçu…");
    } else if (total > 1) {
      progress(`Envoi audio 0/${total}…`);
      if (parts[0] || remote) await stage(0);
      const rest = Array.from({ length: total - 1 }, (_, i) => i + 1);
      let sent = 1;
      const stop = new AbortController();
      opts.signal?.addEventListener("abort", () => stop.abort(), { once: true });
      await mapPool(rest, lanes, async (i) => {
        await stage(i);
        sent += 1;
        progress(`Envoi audio ${sent}/${total}…`);
      }, stop);
    }
    progress("Conversion audio sur le serveur…");
    let waits = 0;
    const opening = (): Record<string, number> => (heavy && waits < MAX_OPEN_WAITS ? { wait: 1 } : {});
    const run = (step?: number, audio: File | null = null) =>
      post({ ...base(), ...feeding, phase: "run", chunkIndex: 0, chunkTotal: total, ...(step != null ? { prepareStep: step } : {}), ...opening() }, audio, RUN_TIMEOUT_MS, progress, { maxAttempts: 8, ...retry });
    let prepared = await run(undefined, !remote && total === 1 ? await loadSlice(parts[0]!) : null);
    while (prepared.wait && !prepared.prepared) {
      waits++;
      progress("Ouverture du fichier sur le serveur…");
      prepared = await run(prepared.prepareStep ?? 0);
    }
    let fed = -1;
    while (prepared && !prepared.prepared && (prepared.prepareStep || prepared.need != null)) {
      throwIfStopped(opts.signal);
      const step = prepared.prepareStep ?? 0;
      if (prepared.need != null) {
        if (prepared.need === fed && !prepared.whole) break;
        fed = prepared.need;
        const slice = remote?.sliceBytes ?? parts[0]!.size;
        const end = prepared.whole ? total : prepared.need + Math.max(1, Math.floor(STREAM_AHEAD_BYTES / slice));
        for (let i = prepared.need; i < Math.min(total, end); i++) await stage(i);
        prepared = await run(step);
        continue;
      }
      progress(`Conversion audio sur le serveur · ${Math.round((prepared.preparedSec ?? 0) / 60)} min prêtes…`);
      prepared = await run(step);
    }
    if (!prepared?.prepared) throw new Error("Préparation audio incomplète. Réimportez le fichier. [préparation · incomplète]");
    progress("Repérage du nombre de personnes…");
    const counted = await post({ uploadId, phase: "count" }, null, PART_TIMEOUT_MS, progress, { maxAttempts: 4, ...retry });
    const n = counted.speakerCount;
    return { uploadId, speakerCount: typeof n === "number" && n >= 1 ? n : null };
  } catch (err) {
    releaseImport(uploadId);
    throw opts.signal?.aborted || isUserStop(err) ? userStopError() : err;
  } finally {
    page.stop();
  }
}

/** Find the slices of a picked file that match an unfinished upload. */
export async function matchSlices(job: PendingImport, parts: File[]): Promise<File[] | null> {
  if (parts.reduce((n, p) => n + p.size, 0) !== job.size) return null;
  const same = parts.length === job.chunkTotal ? parts : await resliceParts(parts, job.sliceBytes);
  return same.length === job.chunkTotal && (await fingerprintOf(same)) === job.fingerprint ? same : null;
}
