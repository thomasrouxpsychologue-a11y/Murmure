/**
 * Client: upload slices → server prepare → short idempotent part requests → stitch.
 */

import { canSplitWindow, Lanes, runWindows, type PartWindow } from "./adaptive-parts";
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
import { dropSlices, loadSlice } from "./slice-store";
import type { VoiceWindow } from "./turn-refinement";
import { backoff, isDocumentHidden, isRetryableStatus, isTransientNetworkError } from "./transient-network";

export type DiarizeEngine = "precision" | "openai";
export type GatewayParts = ClientChunkResult;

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
  refs: "préparation",
  part: "transcription",
};

/** Name the failing step and status, so a screenshot of the error identifies it. */
export function describeFailure(err: unknown, fields: Record<string, string | number>, attempts: number): string {
  const phase = String(fields.phase);
  const step = STEP_NAMES[phase] ?? phase;
  const where = phase === "run" || phase === "refs" ? step : `${step} ${Number(fields.chunkIndex ?? 0) + 1}/${fields.chunkTotal}`;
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
  if (!(err instanceof Error)) return new Error(message);
  try {
    err.message = message;
  } catch {
    return new Error(message);
  }
  return err.message === message ? err : new Error(message);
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
  } = {},
): Promise<ApiResponse> {
  const maxAttempts = opts.long ? LONG_ATTEMPTS : (opts.maxAttempts ?? 6);
  for (let attempt = 1; ; attempt++) {
    if (opts.signal?.aborted) throw new DOMException("Import arrêté.", "AbortError");
    try {
      return await postOnce(fields, audio, timeoutMs, opts.signal);
    } catch (err) {
      if (opts.signal?.aborted) throw err;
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
      if (opts.signal?.aborted) throw err;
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

export async function diarizeServerMp3Parts(opts: {
  parts: File[];
  title: string;
  engine: DiarizeEngine;
  onProgress?: (msg: string) => void;
  onRemaining?: (ms: number | null) => void;
  originalName?: string;
  originalMime?: string;
  options?: ImportOptions;
}): Promise<{ result: DiarizationResult; markdown: string; method: string; precision: boolean }> {
  const createdAt = new Date().toISOString();
  const uploadId = newUploadId();
  const total = opts.parts.length;
  if (!total) throw new Error("Aucun morceau audio à envoyer.");
  const stop = new AbortController();
  const signal = stop.signal;
  const progress = (msg: string) => {
    if (!signal.aborted) opts.onProgress?.(msg);
  };
  let engine = opts.engine;
  const base = () => ({
    uploadId,
    engine,
    originalName: opts.originalName || "audio.bin",
    originalMime: opts.originalMime || "",
  });
  const people = parsePeople(opts.options?.people);
  const speakerCount = effectiveSpeakerCount(opts.options?.speakerCount, people);
  const vocabulary = vocabularyWithPeople(opts.options?.vocabulary ?? [], people).join(", ");
  const hints = { ...(speakerCount ? { speakerCount } : {}), ...(vocabulary ? { vocabulary } : {}) };
  const uploadParallel = isAppleWebKit() ? UPLOAD_PARALLEL_WEBKIT : UPLOAD_PARALLEL;
  let uploadLanes = uploadParallel;
  const heavy = opts.parts.reduce((n, p) => n + p.size, 0) > WHOLE_COPY_BYTES;
  const stage = async (i: number) =>
    post({ ...base(), phase: "stage", chunkIndex: i, chunkTotal: total }, await loadSlice(opts.parts[i]!), STAGE_TIMEOUT_MS, progress, {
      signal,
      long: heavy,
      // An unsteady connection carries on one slice at a time.
      onRetry: () => (uploadLanes = 1),
    });

  // The optional GPU sidecar keeps its earlier pace.
  const partParallel = engine === "precision" ? 3 : DIARIZE_PARALLEL;
  const head = new Uint8Array(await opts.parts[0]!.arrayBuffer());
  const size = opts.parts.reduce((n, p) => n + p.size, 0);
  const eta = new ImportEta(total, guessAudioSeconds(head, size), uploadParallel, partParallel);
  const report = () => {
    if (!signal.aborted) opts.onRemaining?.(eta.remainingMs() || null);
  };

  try {
    // Upload every slice, then prepare separately so each request stays short.
    let sent = 0;
    const uploadOne = async (i: number) => {
      await stage(i);
      sent += 1;
      eta.sliceDone();
      progress(`Envoi audio ${sent}/${total}…`);
      report();
    };
    progress(`Envoi audio 0/${total}…`);
    const indices = opts.parts.map((_, i) => i);
    if (total > 1) {
      await uploadOne(0);
      await mapPool(indices.slice(1), () => uploadLanes, uploadOne, stop);
    }

    eta.startPrepare();
    progress("Conversion audio sur le serveur…");
    let prepared: ApiResponse | null = null;
    // A large file may take several requests to open on the server.
    let waits = 0;
    const opening = (): Record<string, number> => (heavy && waits < MAX_OPEN_WAITS ? { wait: 1 } : {});
    const opened = async (r: ApiResponse, step: number) => {
      while (r.wait && !r.prepared) {
        waits++;
        progress("Ouverture du fichier sur le serveur…");
        r = await post({ ...base(), phase: "run", chunkIndex: 0, chunkTotal: total, prepareStep: step, ...opening() }, null, RUN_TIMEOUT_MS, progress, { maxAttempts: 8, signal });
      }
      waits = 0;
      return r;
    };
    for (let repair = 0; repair < 4 && !prepared; repair++) {
      try {
        prepared = await post(
          { ...base(), phase: "run", chunkIndex: 0, chunkTotal: total, ...opening() },
          total === 1 ? opts.parts[0]! : null,
          RUN_TIMEOUT_MS,
          progress,
          { maxAttempts: heavy ? 8 : 4, signal },
        );
      } catch (err) {
        const missing = err instanceof ApiError ? err.code?.match(/^missing:(\d+)$/) : null;
        if (!missing) throw err;
        await stage(Number(missing[1]));
      }
    }
    if (prepared?.wait) prepared = await opened(prepared, 0);
    // Long recordings are converted a few minutes per request.
    while (prepared && !prepared.prepared && prepared.prepareStep) {
      eta.prepareStepDone(prepared.preparedSec ?? 0);
      report();
      const minutes = Math.round((prepared.preparedSec ?? 0) / 60);
      progress(`Conversion audio sur le serveur · ${minutes} min prêtes…`);
      const step = prepared.prepareStep;
      prepared = await post(
        { ...base(), phase: "run", chunkIndex: 0, chunkTotal: total, prepareStep: step, ...opening() },
        null,
        RUN_TIMEOUT_MS,
        progress,
        { maxAttempts: heavy || (prepared.preparedSec ?? 0) > SESSION_AUDIO_SECONDS ? 8 : 4, signal },
      );
      if (prepared.wait) prepared = await opened(prepared, step);
      if (!prepared.prepared && prepared.prepareStep === step) break;
    }
    const partCount = prepared?.partCount || 0;
    if (!prepared?.prepared || partCount < 1 || !(prepared.durationSec! > 0)) {
      throw new Error("Préparation audio incomplète. Réimportez le fichier. [préparation · incomplète]");
    }

    eta.startTranscribe(partCount, prepared.durationSec ?? 0);
    report();

    const pieces: Piece[] = [];
    let method = "gpt-4o-transcribe-diarize";
    let precision = false;
    let done = 0;

    progress(`Diarisation 0/${partCount}…`);
    const durationSec = prepared.durationSec ?? 0;
    const long = durationSec > SESSION_AUDIO_SECONDS;
    const starts = prepared.partStartsSec ?? [0];
    let busyMs = 0;
    let calls = 0;
    const lanes = new Lanes(partParallel);
    const onRetry = (err: unknown) => {
      if (statusOf(err) === 429) lanes.ease(3_000);
      else if (err instanceof GatewayError || statusOf(err) === 503) lanes.ease();
    };

    // With voice references chosen up front, every part can start at once.
    let seed = SEED_PARTS;
    if (engine === "openai" && partCount > 1) {
      progress("Repérage des voix…");
      try {
        const refs = await post({ ...base(), phase: "refs", ...hints }, null, PART_TIMEOUT_MS, progress, { maxAttempts: 2, signal });
        if (refs.ready) seed = 0;
      } catch (err) {
        if (signal.aborted || isAuthSessionError(err)) throw err;
        if (err instanceof ApiError && (err.code === "database_full" || err.code === "staging_full")) throw err;
      }
      progress(`Diarisation 0/${partCount}…`);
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
          data = await post(fields(), null, PART_TIMEOUT_MS, progress, { stopOn, onRetry, signal, long });
        } catch (err) {
          if (!(err instanceof ApiError && err.code === "fallback")) throw err;
          engine = "openai";
          progress("Précision indisponible — diarisation OpenAI (secours)…");
          data = await post(fields(), null, PART_TIMEOUT_MS, progress, { stopOn, onRetry, signal, long });
        }
      } catch (err) {
        if (signal.aborted || !cutByHost(err)) throw err;
        lanes.ease();
        data = { deferred: true, lengthSec: spanSec, diarizeMs: REQUEST_BUDGET_MS };
      }
      busyMs += Date.now() - began;
      return { ...data, lengthSec: data.lengthSec ?? 0 };
    };
    await runWindows({
      durationMs: Math.round(durationSec * 1000),
      parallel: partParallel,
      lanes,
      seed,
      staggerMs: DIARIZE_STAGGER_MS,
      send,
      onResult: (_w, data) => {
        pieces.push({ offset: data.offsetSec ?? 0, length: data.lengthSec, raw: data.raw ?? [], voices: data.voices, windows: data.windows });
        method = data.method || method;
        precision = precision || Boolean(data.precision);
      },
      onSplit: () => progress("OpenAI répond lentement — découpe plus fine…"),
      onCovered: (coveredSec) => {
        calls += 1;
        eta.covered(coveredSec, busyMs, calls);
        done = Math.min(partCount, Math.floor((coveredSec / durationSec) * partCount + 0.01));
        progress(`Diarisation ${done}/${partCount}…`);
        report();
      },
      onFailure: () => stop.abort(),
    });

    if (long) {
      progress("Assemblage des voix…");
      await new Promise((r) => setTimeout(r, 50));
    }
    const raw = assemblePieces(pieces, speakerCount);
    if (!raw.length) {
      throw new Error(
        "Aucune parole détectée (fichier trop court, silence, ou séance trop bruitée). Réessayez avec un autre enregistrement. [assemblage · vide]",
      );
    }
    let result = buildDiarizationResult({ title: opts.title, createdAt, method, raw });
    if (people.length) {
      try {
        result = nameSpeakers(result, { people, count: speakerCount, inOrder: opts.options?.peopleInOrder });
      } catch {
        // Names are a help: never lose a finished import over them.
        result = { ...result, people };
      }
    }
    const turns = resultToTurns(result).map((t) => ({ speaker: t.speaker, text: t.text }));
    return {
      result,
      markdown: turnsToMarkdown({ title: opts.title, createdAt, turns }),
      method: result.method,
      precision,
    };
  } finally {
    stop.abort();
    void postOnce({ ...base(), phase: "done" }, null, 10_000).catch(() => undefined);
  }
}

export async function diarizePartsParallel(opts: {
  gateway: GatewayParts;
  title: string;
  engine: DiarizeEngine;
  onProgress?: (msg: string) => void;
  options?: ImportOptions;
  onRemaining?: (ms: number | null) => void;
}) {
  let parts = opts.gateway.parts;
  for (const size of [CHUNK_RETRY_BYTES, MIN_UPLOAD_BYTES, 0]) {
    try {
      const out = await diarizeServerMp3Parts({
        parts,
        title: opts.title,
        engine: opts.engine,
        onProgress: opts.onProgress,
        options: opts.options,
        onRemaining: opts.onRemaining,
        originalName: opts.gateway.uploadName,
        originalMime: opts.gateway.uploadMime,
      });
      void dropSlices(parts);
      return out;
    } catch (err) {
      if (statusOf(err) !== 413 || !size) {
        // After a lost session the same slices are sent again.
        if (!isAuthSessionError(err)) void dropSlices(parts);
        throw err;
      }
      opts.onRemaining?.(null);
      opts.onProgress?.("Envoi refusé (413) — nouvel essai avec des morceaux plus petits…");
      parts = await resliceParts(parts, size);
    }
  }
  throw new Error("Envoi audio impossible.");
}
