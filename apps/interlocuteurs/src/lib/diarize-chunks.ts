/**
 * Client: upload slices → server prepare → short idempotent part requests → stitch.
 */

import { apiFetch, isAuthSessionError } from "./api-fetch";
import { isAppleWebKit } from "./audio-file";
import { CHUNK_RETRY_BYTES, CLIENT_UPLOAD_BYTES, DIARIZE_PARALLEL, MIN_UPLOAD_BYTES } from "./audio-limits";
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
import type { ImportOptions } from "./import-options";
import { countFinished, fingerprintOf, finishedSplit, type ImportSession, type ImportState } from "./import-session";
import { dropSlices, forgetImport, keepSlices, rememberImport, type PendingImport } from "./import-store";
import { watchPage, type PageWatch } from "./page-lifecycle";
import type { Voice } from "./link-speakers";
import { guessAudioSeconds, ImportEta, SEED_PARTS } from "./import-eta";
import { stitchPieces, type Piece } from "./stitch";
import { assemblePieces, type VoiceWindow } from "./turn-refinement";
import { backoff, isDocumentHidden, isRetryableStatus, isTransientNetworkError, sleep, waitUntilVisible } from "./transient-network";

export type DiarizeEngine = "precision" | "openai";
export type GatewayParts = ClientChunkResult;

const STAGE_TIMEOUT_MS = 45_000;
const RUN_TIMEOUT_MS = 50_000;
const PART_TIMEOUT_MS = 50_000;

type ApiResponse = {
  ok?: boolean;
  error?: string;
  detail?: string;
  retryable?: boolean;
  code?: string;
  prepared?: boolean;
  prepareStep?: number;
  preparedSec?: number;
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
  found?: boolean;
  saved?: boolean;
  state?: ImportState;
};

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
    readonly code?: string,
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
): Promise<GatewayParts> {
  return prepareClientWhisperParts(blob, fileName, { partBytes, onProgress });
}

function newUploadId(): string {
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
    );
  }
  return json;
}

const authStatus = new WeakMap<Error, string>();

const STEP_NAMES: Record<string, string> = {
  stage: "envoi",
  run: "préparation",
  part: "transcription",
  resume: "reprise",
};

/** Name the failing step and status, so a screenshot of the error identifies it. */
export function describeFailure(err: unknown, fields: Record<string, string | number>, attempts: number): string {
  const phase = String(fields.phase);
  const step = STEP_NAMES[phase] ?? phase;
  const where = phase === "run" || phase === "resume" ? step : `${step} ${Number(fields.chunkIndex ?? 0) + 1}/${fields.chunkTotal}`;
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
  let out: Error = new Error(message);
  if (err instanceof Error) {
    try {
      err.message = message;
      if (err.message === message) out = err;
    } catch {
      /* read-only message */
    }
  }
  if (keep) resumable.add(out);
  return out;
}

const resumable = new WeakSet<Error>();

/** True when the import stopped for a passing reason and its progress was kept. */
export function canResume(err: unknown): boolean {
  return err instanceof Error && resumable.has(err);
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

/** One request that also ends when the page comes back from a long absence. */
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
    stopOn?: (err: unknown, attempt: number) => boolean;
    signal?: AbortSignal;
    page?: PageWatch;
  } = {},
): Promise<ApiResponse> {
  const maxAttempts = opts.maxAttempts ?? 6;
  let free = 0;
  for (let attempt = 1; ; attempt++) {
    if (opts.signal?.aborted) throw new DOMException("Import arrêté.", "AbortError");
    const epoch = opts.page?.epoch() ?? 0;
    try {
      return await postWatched(fields, audio, timeoutMs, opts.signal, opts.page);
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      // A request cut by a locked screen or a hidden page costs no attempt.
      if (opts.page && !statusOf(err) && retryable(err) && free < 20 && opts.page.interrupted(epoch)) {
        free += 1;
        attempt -= 1;
        if (isDocumentHidden()) onProgress?.("Écran verrouillé — reprise au déverrouillage…");
        await untilAborted(waitUntilVisible().then(() => sleep(500)), opts.signal);
        if (opts.signal?.aborted) throw err;
        continue;
      }
      // Rate limits reset per minute, so wait those out longer.
      const limit = statusOf(err) === 429 ? Math.max(maxAttempts, 10) : maxAttempts;
      if (!retryable(err) || attempt >= limit || opts.stopOn?.(err, attempt)) {
        throw tagFailure(err, fields, attempt);
      }
      onProgress?.(
        isDocumentHidden()
          ? "Écran verrouillé — reprise au déverrouillage…"
          : err instanceof ApiError && err.code === "busy"
            ? "Partie en cours de transcription sur le serveur…"
            : `Connexion instable — nouvel essai ${attempt + 1}/${limit}…`,
      );
      await untilAborted(backoff(attempt, statusOf(err) === 429 ? 3_000 : 700), opts.signal);
      if (opts.signal?.aborted) throw err;
    }
  }
}

export { stitchPieces };

/** Run items in parallel; the first failure stops the others before it is thrown. */
async function mapPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>, stop: AbortController) {
  let next = 0;
  let failure: { err: unknown } | null = null;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (!failure && next < items.length) {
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

/** An unfinished import as the server knows it. */
export type ResumePoint = {
  job: PendingImport;
  /** Null when no slice reached the server. */
  state: ImportState | null;
  progress: ApiResponse | null;
};

export async function findImport(job: PendingImport): Promise<{ point: ResumePoint | null; saved: boolean }> {
  const data = await post({ uploadId: job.uploadId, phase: "resume" }, null, RUN_TIMEOUT_MS, undefined, { maxAttempts: 3 });
  if (!data.found || !data.state) return { point: null, saved: Boolean(data.saved) };
  const { state } = data;
  return {
    saved: state.saved,
    point: {
      job: { uploadId: state.uploadId, session: state.session, uploadName: state.uploadName, uploadMime: state.uploadMime, chunkTotal: state.chunkTotal },
      state,
      progress: data.prepared !== undefined ? data : null,
    },
  };
}

/** Free what the server keeps for an import. */
export function releaseImport(uploadId: string): void {
  forgetImport(uploadId);
  void postOnce({ uploadId, phase: "done" }, null, 10_000).catch(() => undefined);
}

export function describeResume(point: ResumePoint): string {
  const { state, progress } = point;
  if (progress?.prepared) {
    const n = countFinished(state?.finished ?? []);
    return `${n}/${progress.partCount ?? 0} partie${n > 1 ? "s" : ""} déjà transcrite${n > 1 ? "s" : ""}`;
  }
  if (progress) return `conversion reprise à ${Math.round((progress.preparedSec ?? 0) / 60)} min`;
  if (state?.uploaded) return "envoi déjà terminé";
  return `${state?.staged.length ?? 0}/${point.job.chunkTotal} morceaux déjà envoyés`;
}

type Callbacks = {
  onProgress?: (msg: string) => void;
  onRemaining?: (ms: number | null) => void;
  /** Called when the import carries on after an interruption. */
  onResume?: (detail: string) => void;
  /** Leave the import on the server after success, until its result is saved. */
  keepUntilSaved?: boolean;
};

export async function diarizeServerMp3Parts(opts: Callbacks & {
  parts: File[];
  title: string;
  engine: DiarizeEngine;
  originalName?: string;
  originalMime?: string;
  options?: ImportOptions;
  resume?: ResumePoint;
}): Promise<{ result: DiarizationResult; markdown: string; method: string; precision: boolean; uploadId: string; uploadParts: number }> {
  const resume = opts.resume;
  const known = resume?.state ?? null;
  const total = known ? known.chunkTotal : opts.parts.length;
  if (!total) throw new Error("Aucun morceau audio à envoyer.");
  if (!known?.uploaded && opts.parts.length !== total) throw new Error("Morceaux audio manquants. Choisissez le même fichier.");
  const session: ImportSession = resume?.job.session ?? {
    title: opts.title,
    createdAt: new Date().toISOString(),
    engine: opts.engine,
    options: opts.options ?? {},
    fingerprint: opts.keepUntilSaved ? await fingerprintOf(opts.parts) : "",
  };
  const { createdAt, title } = session;
  const uploadId = resume?.job.uploadId ?? newUploadId();
  const job: PendingImport = resume?.job ?? {
    uploadId,
    session,
    uploadName: opts.originalName || "audio.bin",
    uploadMime: opts.originalMime || "",
    chunkTotal: total,
  };
  let kept: Promise<void> = Promise.resolve();
  if (opts.keepUntilSaved) {
    rememberImport(job);
    if (!known?.uploaded) kept = keepSlices(uploadId, opts.parts);
  }
  const stop = new AbortController();
  const signal = stop.signal;
  const progress = (msg: string) => {
    if (!signal.aborted) opts.onProgress?.(msg);
  };
  let engine = opts.engine;
  const earlier = [...(known?.finished ?? []), ...(known?.active ?? [])];
  if (earlier.some((f) => f.engine === "openai")) engine = "openai";
  const base = () => ({
    uploadId,
    engine,
    originalName: job.uploadName,
    originalMime: job.uploadMime,
  });
  const speakerCount = session.options.speakerCount;
  const vocabulary = session.options.vocabulary?.join(", ") ?? "";
  const hints = { ...(speakerCount ? { speakerCount } : {}), ...(vocabulary ? { vocabulary } : {}) };

  let where = "";
  let last = "";
  let resumed = false;
  const say = (msg: string, now: string) => {
    last = msg;
    where = now;
    if (resumed && !signal.aborted) opts.onResume?.(where);
    progress(msg);
  };
  const page = watchPage(() => {
    if (signal.aborted) return;
    resumed = true;
    opts.onResume?.(where);
    if (last) progress(last);
  });
  const retry = { signal, page };
  const withSession = () => ({ ...base(), session: JSON.stringify(session) });
  const stage = (i: number) =>
    post({ ...withSession(), phase: "stage", chunkIndex: i, chunkTotal: total }, opts.parts[i]!, STAGE_TIMEOUT_MS, progress, retry);

  const uploadParallel = isAppleWebKit() ? 1 : 3;
  const partParallel = isAppleWebKit() ? 2 : DIARIZE_PARALLEL;
  const staged = new Set(known?.staged ?? []);
  const head = opts.parts[0] ? new Uint8Array(await opts.parts[0].arrayBuffer()) : new Uint8Array(0);
  const size = opts.parts.reduce((n, p) => n + p.size, 0);
  const eta = new ImportEta(Math.max(1, total - staged.size), guessAudioSeconds(head, size), uploadParallel, partParallel);
  const report = () => {
    if (!signal.aborted) opts.onRemaining?.(eta.remainingMs() || null);
  };
  if (resume) {
    resumed = true;
    where = describeResume(resume);
    opts.onResume?.(where);
  }

  let keep = false;
  try {
    // Upload every slice, then prepare separately so each request stays short.
    if (!known?.uploaded) {
      let sent = staged.size;
      const sentNow = () => say(`Envoi audio ${sent}/${total}…`, `${sent}/${total} morceaux déjà envoyés`);
      const uploadOne = async (i: number) => {
        await stage(i);
        sent += 1;
        eta.sliceDone();
        sentNow();
        report();
      };
      sentNow();
      const indices = opts.parts.map((_, i) => i).filter((i) => !staged.has(i));
      if (total > 1 && indices.length) {
        // The first slice creates the import on the server.
        if (!known) await uploadOne(indices.shift()!);
        await mapPool(indices, uploadParallel, uploadOne, stop);
      }
    }

    eta.startPrepare();
    say("Conversion audio sur le serveur…", "envoi déjà terminé");
    let prepared: ApiResponse | null = resume?.progress ?? null;
    const inline = total === 1 && !known?.uploaded;
    for (let repair = 0; repair < 4 && !prepared; repair++) {
      try {
        prepared = await post(
          { ...(inline ? withSession() : base()), phase: "run", chunkIndex: 0, chunkTotal: total },
          inline ? opts.parts[0]! : null,
          RUN_TIMEOUT_MS,
          progress,
          { maxAttempts: 4, ...retry },
        );
      } catch (err) {
        const missing = err instanceof ApiError ? err.code?.match(/^missing:(\d+)$/) : null;
        if (!missing || !opts.parts[Number(missing[1])]) throw err;
        await stage(Number(missing[1]));
      }
    }
    if (opts.keepUntilSaved) void kept.then(() => dropSlices(uploadId));
    // Long recordings are converted a few minutes per request.
    let resumedStep = Boolean(resume?.progress);
    while (prepared && !prepared.prepared && prepared.prepareStep) {
      if (!resumedStep) eta.prepareStepDone(prepared.preparedSec ?? 0);
      resumedStep = false;
      report();
      const minutes = Math.round((prepared.preparedSec ?? 0) / 60);
      say(`Conversion audio sur le serveur · ${minutes} min prêtes…`, `conversion reprise à ${minutes} min`);
      const step = prepared.prepareStep;
      prepared = await post(
        { ...base(), phase: "run", chunkIndex: 0, chunkTotal: total, prepareStep: step },
        null,
        RUN_TIMEOUT_MS,
        progress,
        { maxAttempts: 4, ...retry },
      );
      if (!prepared.prepared && prepared.prepareStep === step) break;
    }
    const partCount = prepared?.partCount || 0;
    if (!prepared?.prepared || partCount < 1) {
      throw new Error("Préparation audio incomplète. Réimportez le fichier. [préparation · incomplète]");
    }

    eta.startTranscribe(partCount, prepared.durationSec ?? 0);
    report();

    const pieces: Piece[] = [];
    let method = "gpt-4o-transcribe-diarize";
    let precision = false;
    const finished = known?.finished ?? [];
    const reused = new Set(
      [...new Set(finished.map((f) => f.index))].filter((i) => countFinished(finished.filter((f) => f.index === i)) === 1),
    );
    eta.partsReused(reused.size);
    let done = reused.size;
    let split = 1;
    let slowParts = 0;
    const count = () => {
      say(`Diarisation ${done}/${partCount}…`, `${done}/${partCount} partie${done > 1 ? "s" : ""} déjà transcrite${done > 1 ? "s" : ""}`);
    };

    const runPart = async (i: number) => {
      const cached = reused.has(i);
      if (!cached) eta.partStarted(i);
      const start = earlier.some((f) => f.index === i) ? finishedSplit(earlier, i) : split;
      for (let subTotal = start; ; subTotal *= 2) {
        const local: Piece[] = [];
        try {
          for (let subIndex = 0; subIndex < subTotal; subIndex++) {
            // A piece already done is read back under the engine that did it.
            const prior = earlier.find((f) => f.index === i && f.subTotal === subTotal && f.subIndex === subIndex);
            const fields = (e: DiarizeEngine) => ({ ...base(), engine: e, phase: "part", chunkIndex: i, chunkTotal: partCount, subIndex, subTotal, ...hints });
            const canSplit = subTotal < 4;
            const stopOn = (err: unknown, attempt: number) =>
              (err instanceof ApiError && err.code === "fallback") || (canSplit && isSlow(err) && attempt >= 2);
            let data: ApiResponse;
            try {
              data = await post(fields(prior?.engine ?? engine), null, PART_TIMEOUT_MS, progress, { stopOn, ...retry });
            } catch (err) {
              if (!(err instanceof ApiError && err.code === "fallback")) throw err;
              engine = "openai";
              progress("Précision indisponible — diarisation OpenAI (secours)…");
              data = await post(fields(engine), null, PART_TIMEOUT_MS, progress, { stopOn, ...retry });
            }
            local.push({ offset: data.offsetSec ?? 0, length: data.lengthSec ?? 0, raw: data.raw ?? [], voices: data.voices, windows: data.windows });
            method = data.method || method;
            precision = precision || Boolean(data.precision);
          }
          pieces.push(...local);
          break;
        } catch (err) {
          if (signal.aborted) throw err;
          if (subTotal < 4 && isSlow(err)) {
            // One slow part is cut alone; later parts follow only if it keeps happening.
            if (subTotal === split) slowParts += 1;
            if (slowParts >= 2) split = Math.max(split, subTotal * 2);
            progress(`Partie ${i + 1}/${partCount} trop lente — découpe plus fine…`);
            continue;
          }
          throw err;
        }
      }
      if (!cached) {
        done += 1;
        eta.partDone(i);
        count();
        report();
      }
    };

    count();
    report();
    const order = Array.from({ length: partCount }, (_, i) => i);
    // The first parts run alone so later ones reuse the same speaker voices.
    const seed = Math.min(partCount, SEED_PARTS);
    for (const i of order.slice(0, seed)) await runPart(i);
    await mapPool(order.slice(seed), partParallel, runPart, stop);

    const raw = assemblePieces(pieces, speakerCount);
    if (!raw.length) {
      throw new Error(
        "Aucune parole détectée (fichier trop court, silence, ou séance trop bruitée). Réessayez avec un autre enregistrement. [assemblage · vide]",
      );
    }
    const result = buildDiarizationResult({ title, createdAt, method, raw });
    const turns = resultToTurns(result).map((t) => ({ speaker: t.speaker, text: t.text }));
    const out = {
      result,
      markdown: turnsToMarkdown({ title, createdAt, turns }),
      method: result.method,
      precision,
      uploadId,
      uploadParts: total,
    };
    keep = Boolean(opts.keepUntilSaved);
    return out;
  } catch (err) {
    keep = Boolean(opts.keepUntilSaved) && canResume(err);
    throw err;
  } finally {
    stop.abort();
    page.stop();
    if (!keep) {
      if (opts.keepUntilSaved) {
        releaseImport(uploadId);
        void kept.then(() => dropSlices(uploadId));
      }
      else void postOnce({ ...base(), phase: "done" }, null, 10_000).catch(() => undefined);
    }
  }
}

export async function diarizePartsParallel(opts: Callbacks & {
  gateway: GatewayParts;
  title: string;
  engine: DiarizeEngine;
  options?: ImportOptions;
}) {
  let parts = opts.gateway.parts;
  for (const size of [CHUNK_RETRY_BYTES, MIN_UPLOAD_BYTES, 0]) {
    try {
      return await diarizeServerMp3Parts({
        parts,
        title: opts.title,
        engine: opts.engine,
        onProgress: opts.onProgress,
        onResume: opts.onResume,
        keepUntilSaved: opts.keepUntilSaved,
        options: opts.options,
        onRemaining: opts.onRemaining,
        originalName: opts.gateway.uploadName,
        originalMime: opts.gateway.uploadMime,
      });
    } catch (err) {
      if (statusOf(err) !== 413 || !size) throw err;
      opts.onRemaining?.(null);
      opts.onProgress?.("Envoi refusé (413) — nouvel essai avec des morceaux plus petits…");
      parts = await resliceParts(parts, size);
    }
  }
  throw new Error("Envoi audio impossible.");
}

/** Find the slices of a picked file that match an unfinished upload. */
export async function matchSlices(job: PendingImport, parts: File[]): Promise<File[] | null> {
  for (const size of [CHUNK_RETRY_BYTES, MIN_UPLOAD_BYTES, 0]) {
    if (parts.length === job.chunkTotal && (await fingerprintOf(parts)) === job.session.fingerprint) return parts;
    if (!size || parts.length > job.chunkTotal) break;
    parts = await resliceParts(parts, size);
  }
  return null;
}
