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
import { guessAudioSeconds, ImportEta, SEED_PARTS } from "./import-eta";
import { stitchPieces, type Piece } from "./stitch";
import { backoff, isDocumentHidden, isRetryableStatus, isTransientNetworkError } from "./transient-network";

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
  method?: string;
  precision?: boolean;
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

async function postOnce(fields: Record<string, string | number>, audio: File | null, timeoutMs: number): Promise<ApiResponse> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  if (audio) form.append("audio", audio, audio.name);
  const res = await apiFetch("/api/diarize-audio", { method: "POST", body: form, timeoutMs });
  const json = await readJsonResponse<ApiResponse>(res, "Diarisation audio impossible");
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

async function post(
  fields: Record<string, string | number>,
  audio: File | null,
  timeoutMs: number,
  onProgress?: (msg: string) => void,
  opts: { maxAttempts?: number; stopOn?: (err: unknown, attempt: number) => boolean } = {},
): Promise<ApiResponse> {
  const maxAttempts = opts.maxAttempts ?? 6;
  for (let attempt = 1; ; attempt++) {
    try {
      return await postOnce(fields, audio, timeoutMs);
    } catch (err) {
      if (!retryable(err) || attempt >= maxAttempts || opts.stopOn?.(err, attempt)) throw err;
      onProgress?.(
        isDocumentHidden()
          ? "Écran verrouillé — reprise au déverrouillage…"
          : `Connexion instable — nouvel essai ${attempt + 1}/${maxAttempts}…`,
      );
      await backoff(attempt, statusOf(err) === 429 ? 3_000 : 700);
    }
  }
}

export { stitchPieces };

async function mapPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (!failed && next < items.length) {
        const item = items[next++]!;
        try {
          await fn(item);
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    }),
  );
}

export async function diarizeServerMp3Parts(opts: {
  parts: File[];
  title: string;
  engine: DiarizeEngine;
  onProgress?: (msg: string) => void;
  onRemaining?: (ms: number | null) => void;
  originalName?: string;
  originalMime?: string;
}): Promise<{ result: DiarizationResult; markdown: string; method: string; precision: boolean }> {
  const createdAt = new Date().toISOString();
  const uploadId = newUploadId();
  const total = opts.parts.length;
  if (!total) throw new Error("Aucun morceau audio à envoyer.");
  const progress = opts.onProgress;
  let engine = opts.engine;
  const base = () => ({
    uploadId,
    engine,
    originalName: opts.originalName || "audio.bin",
    originalMime: opts.originalMime || "",
  });
  const stage = (i: number) =>
    post({ ...base(), phase: "stage", chunkIndex: i, chunkTotal: total }, opts.parts[i]!, STAGE_TIMEOUT_MS, progress);

  const uploadParallel = isAppleWebKit() ? 1 : 3;
  const partParallel = isAppleWebKit() ? 2 : DIARIZE_PARALLEL;
  const head = new Uint8Array(await opts.parts[0]!.arrayBuffer());
  const size = opts.parts.reduce((n, p) => n + p.size, 0);
  const eta = new ImportEta(total, guessAudioSeconds(head, size), uploadParallel, partParallel);
  const report = () => opts.onRemaining?.(eta.remainingMs() || null);

  try {
    // Upload every slice, then prepare separately so each request stays short.
    let sent = 0;
    const uploadOne = async (i: number) => {
      await stage(i);
      sent += 1;
      eta.sliceDone();
      progress?.(`Envoi audio ${sent}/${total}…`);
      report();
    };
    progress?.(`Envoi audio 0/${total}…`);
    const indices = opts.parts.map((_, i) => i);
    if (total > 1) {
      await uploadOne(0);
      await mapPool(indices.slice(1), uploadParallel, uploadOne);
    }

    eta.startPrepare();
    progress?.("Conversion audio sur le serveur…");
    let prepared: ApiResponse | null = null;
    for (let repair = 0; repair < 4 && !prepared; repair++) {
      try {
        prepared = await post(
          { ...base(), phase: "run", chunkIndex: 0, chunkTotal: total },
          total === 1 ? opts.parts[0]! : null,
          RUN_TIMEOUT_MS,
          progress,
          { maxAttempts: 4 },
        );
      } catch (err) {
        const missing = err instanceof ApiError ? err.code?.match(/^missing:(\d+)$/) : null;
        if (!missing) throw err;
        await stage(Number(missing[1]));
      }
    }
    // Long recordings are converted a few minutes per request.
    while (prepared && !prepared.prepared && prepared.prepareStep) {
      eta.prepareStepDone(prepared.preparedSec ?? 0);
      report();
      const minutes = Math.round((prepared.preparedSec ?? 0) / 60);
      progress?.(`Conversion audio sur le serveur · ${minutes} min prêtes…`);
      const step = prepared.prepareStep;
      prepared = await post(
        { ...base(), phase: "run", chunkIndex: 0, chunkTotal: total, prepareStep: step },
        null,
        RUN_TIMEOUT_MS,
        progress,
        { maxAttempts: 4 },
      );
      if (!prepared.prepared && prepared.prepareStep === step) break;
    }
    const partCount = prepared?.partCount || 0;
    if (!prepared?.prepared || partCount < 1) {
      throw new Error("Préparation audio incomplète. Réimportez le fichier.");
    }

    eta.startTranscribe(partCount, prepared.durationSec ?? 0);
    report();

    const pieces: Piece[] = [];
    let method = "gpt-4o-transcribe-diarize";
    let precision = false;
    let done = 0;
    let split = 1;

    const runPart = async (i: number) => {
      const began = Date.now();
      for (let subTotal = split; ; subTotal *= 2) {
        const local: Piece[] = [];
        try {
          for (let subIndex = 0; subIndex < subTotal; subIndex++) {
            const fields = () => ({ ...base(), phase: "part", chunkIndex: i, chunkTotal: partCount, subIndex, subTotal });
            const canSplit = subTotal < 4;
            const stopOn = (err: unknown, attempt: number) =>
              (err instanceof ApiError && err.code === "fallback") || (canSplit && isSlow(err) && attempt >= 2);
            let data: ApiResponse;
            try {
              data = await post(fields(), null, PART_TIMEOUT_MS, progress, { stopOn });
            } catch (err) {
              if (!(err instanceof ApiError && err.code === "fallback")) throw err;
              engine = "openai";
              progress?.("Précision indisponible — diarisation OpenAI (secours)…");
              data = await post(fields(), null, PART_TIMEOUT_MS, progress, { stopOn });
            }
            local.push({ offset: data.offsetSec ?? 0, length: data.lengthSec ?? 0, raw: data.raw ?? [] });
            method = data.method || method;
            precision = precision || Boolean(data.precision);
          }
          pieces.push(...local);
          break;
        } catch (err) {
          if (subTotal < 4 && isSlow(err)) {
            split = Math.max(split, subTotal * 2);
            progress?.(`Partie ${i + 1}/${partCount} trop lente — découpe plus fine…`);
            continue;
          }
          throw err;
        }
      }
      done += 1;
      eta.partDone(Date.now() - began);
      progress?.(`Diarisation ${done}/${partCount}…`);
      report();
    };

    progress?.(`Diarisation 0/${partCount}…`);
    const order = Array.from({ length: partCount }, (_, i) => i);
    // The first parts run alone so later ones reuse the same speaker voices.
    const seed = Math.min(partCount, SEED_PARTS);
    for (const i of order.slice(0, seed)) await runPart(i);
    await mapPool(order.slice(seed), partParallel, runPart);

    const raw = stitchPieces(pieces);
    if (!raw.length) {
      throw new Error(
        "Aucune parole détectée (fichier trop court, silence, ou séance trop bruitée). Réessayez avec un autre enregistrement.",
      );
    }
    const result = buildDiarizationResult({ title: opts.title, createdAt, method, raw });
    const turns = resultToTurns(result).map((t) => ({ speaker: t.speaker, text: t.text }));
    return {
      result,
      markdown: turnsToMarkdown({ title: opts.title, createdAt, turns }),
      method: result.method,
      precision,
    };
  } finally {
    void postOnce({ ...base(), phase: "done" }, null, 10_000).catch(() => undefined);
  }
}

export async function diarizePartsParallel(opts: {
  gateway: GatewayParts;
  title: string;
  engine: DiarizeEngine;
  onProgress?: (msg: string) => void;
  onRemaining?: (ms: number | null) => void;
}) {
  let parts = opts.gateway.parts;
  for (const size of [CHUNK_RETRY_BYTES, MIN_UPLOAD_BYTES, 0]) {
    try {
      return await diarizeServerMp3Parts({
        parts,
        title: opts.title,
        engine: opts.engine,
        onProgress: opts.onProgress,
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
