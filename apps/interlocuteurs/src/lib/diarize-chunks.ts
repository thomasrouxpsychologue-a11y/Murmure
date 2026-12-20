/**
 * Client: split → parallel diarize under gateway limits → stitch timeline.
 */

import {
  CHUNK_OVERLAP_SECONDS,
  CHUNK_RETRY_BYTES,
  CLIENT_UPLOAD_BYTES,
  DIARIZE_PARALLEL,
  GATEWAY_MAX_BYTES,
} from "./audio-limits";
import {
  buildDiarizationResult,
  resultToTurns,
} from "./diarization-build";
import type {
  DiarizationResult,
  RawDiarizedSegment,
} from "./diarization-types";
import { turnsToMarkdown } from "./diarize-md";
import { isAppleWebKit } from "./audio-file";
import {
  apiFetch,
  AuthSessionError,
  isAuthSessionError,
  rememberAuthorizeUrl,
} from "./api-fetch";
import {
  type ClientChunkProgress,
  prepareClientWhisperParts,
} from "./client-audio-chunk";
import { readJsonResponse } from "./http-json";
import {
  isTransientNetworkError,
  withBackgroundRetries,
} from "./transient-network";

export type DiarizeEngine = "precision" | "openai";

export type GatewayParts = {
  parts: File[];
  partStartsSec: number[];
  overlapSec: number;
  /** `server-mp3` → opaque chunks reassembled + ffmpeg on the server. */
  method?:
    | "none"
    | "wav"
    | "webaudio"
    | "mp3"
    | "bytes"
    | "whole"
    | "server-mp3";
};

type PartResponse = {
  raw?: RawDiarizedSegment[];
  result?: DiarizationResult;
  markdown?: string;
  method?: string;
  precision?: boolean;
  durationSec?: number;
  error?: string;
  detail?: string;
  serverMp3?: boolean;
  ok?: boolean;
  prepared?: boolean;
  uploadId?: string;
  partCount?: number;
  partStartsSec?: number[];
  overlapSec?: number;
  chunkIndex?: number;
  chunkTotal?: number;
};

function is413(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /413|trop lourd|Payload Too Large|too large|passerelle/i.test(msg);
}

/** Ensure every part fits under the gateway body cap (re-split if needed). */
const STAGE_POST_TIMEOUT_MS = 90_000;
const RUN_POST_TIMEOUT_MS = 280_000;

export async function ensureGatewayParts(
  blob: Blob,
  fileName: string,
  partBytes = CLIENT_UPLOAD_BYTES,
  onProgress?: ClientChunkProgress,
): Promise<GatewayParts> {
  const budget = Math.min(
    partBytes,
    CLIENT_UPLOAD_BYTES,
    GATEWAY_MAX_BYTES - 96 * 1024,
  );
  const prepared = await prepareClientWhisperParts(blob, fileName, {
    force: blob.size > budget,
    partBytes: budget,
    onProgress,
  });

  // Server compressed pipeline: opaque chunks already sized for the gateway.
  if (prepared.method === "server-mp3" || prepared.method === "whole") {
    for (const p of prepared.parts) {
      if (p.size > GATEWAY_MAX_BYTES) {
        throw new Error(
          "Morceau audio encore trop lourd pour la passerelle. Réessayez, ou exportez en WAV mono 16 kHz depuis Plaud.",
        );
      }
    }
    return {
      parts: prepared.parts,
      partStartsSec: prepared.partStartsSec,
      overlapSec: 0,
      method: prepared.method,
    };
  }

  const out: File[] = [];
  const starts: number[] = [];
  let overlapSec = prepared.overlapSec;
  let method: GatewayParts["method"] = prepared.method;

  for (let i = 0; i < prepared.parts.length; i++) {
    const p = prepared.parts[i]!;
    const baseStart = prepared.partStartsSec[i] ?? i * 60;
    if (p.size <= GATEWAY_MAX_BYTES) {
      out.push(p);
      starts.push(baseStart);
      continue;
    }
    const again = await prepareClientWhisperParts(p, p.name || fileName, {
      force: true,
      partBytes: Math.min(CHUNK_RETRY_BYTES, GATEWAY_MAX_BYTES - 96 * 1024),
    });
    if (again.method === "server-mp3") method = "server-mp3";
    for (let j = 0; j < again.parts.length; j++) {
      const q = again.parts[j]!;
      if (q.size > GATEWAY_MAX_BYTES) {
        throw new Error(
          "Impossible de découper sous la limite passerelle. Exportez en WAV mono 16 kHz plus court depuis Plaud.",
        );
      }
      out.push(q);
      starts.push(baseStart + (again.partStartsSec[j] ?? j * 30));
    }
    if (again.overlapSec > 0) overlapSec = again.overlapSec;
  }

  const parts = out.length ? out : prepared.parts;
  const partStartsSec = starts.length
    ? starts
    : prepared.partStartsSec.length
      ? prepared.partStartsSec
      : parts.map((_, i) => i * 60);

  return {
    parts,
    partStartsSec: partStartsSec.slice(0, parts.length),
    overlapSec: parts.length > 1 ? overlapSec || CHUNK_OVERLAP_SECONDS : 0,
    method,
  };
}

function newUploadId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `audio_${crypto.randomUUID().replace(/-/g, "")}`;
  }
  return `audio_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function looksCompressedUploadName(name: string, type: string): boolean {
  return (
    /\.(mp3|mpeg|m4a|mp4|aac|alac|flac|ogg|opus|webm|caf)$/i.test(name) ||
    /mpeg|mp3|mp4|m4a|aac|flac|ogg|opus|webm|caf/i.test(type) ||
    /^(mp3|audio)-chunk-/i.test(name)
  );
}

/**
 * Upload opaque compressed byte chunks for server reassembly + ffmpeg + diarize.
 * Last request (phase=run) returns the full narration payload.
 * Works for MP3, M4A, FLAC, OGG, CAF, WEBM… (not just MP3).
 */
export async function diarizeServerMp3Parts(opts: {
  parts: File[];
  title: string;
  engine: DiarizeEngine;
  onProgress?: (msg: string) => void;
  /** Original container name/mime (before opaque chunking). */
  originalName?: string;
  originalMime?: string;
}): Promise<{
  result: DiarizationResult;
  markdown: string;
  method: string;
  precision: boolean;
}> {
  const createdAt = new Date().toISOString();
  const uploadId = newUploadId();
  const total = opts.parts.length;
  if (!total) throw new Error("Aucun morceau audio à envoyer.");

  const originalName =
    opts.originalName ||
    opts.parts.find((p) => looksCompressedUploadName(p.name || "", p.type || ""))
      ?.name ||
    "audio.bin";
  const originalMime =
    opts.originalMime ||
    opts.parts.find((p) => p.type && p.type !== "application/octet-stream")
      ?.type ||
    "";

  opts.onProgress?.(
    total > 1
      ? `Envoi audio au serveur (${total} morceaux) — conversion ffmpeg…`
      : "Envoi audio — conversion ffmpeg serveur…",
  );

  let prepared: PartResponse | null = null;
  for (let i = 0; i < total; i++) {
    const part = opts.parts[i]!;
    const isLast = i === total - 1;
    opts.onProgress?.(
      total > 1
        ? `Audio ${i + 1}/${total} → serveur${isLast ? " · conversion…" : "…"}`
        : "Audio → serveur · conversion ffmpeg…",
    );

    const form = new FormData();
    form.append("title", opts.title);
    form.append("createdAt", createdAt);
    form.append("engine", opts.engine);
    form.append("phase", isLast ? "run" : "stage");
    form.append("uploadId", uploadId);
    form.append("chunkIndex", String(i));
    form.append("chunkTotal", String(total));
    form.append("originalName", originalName);
    if (originalMime) form.append("originalMime", originalMime);
    form.append("audio", part, part.name || `audio-chunk-${i}.bin`);

    const data = await withBackgroundRetries(
      async () => {
        let res: Response;
        try {
          res = await apiFetch("/api/diarize-audio", {
            method: "POST",
            body: form,
            timeoutMs: isLast ? RUN_POST_TIMEOUT_MS : STAGE_POST_TIMEOUT_MS,
          });
        } catch (err) {
          if (isAuthSessionError(err)) {
            if (err instanceof AuthSessionError && err.authorizeUrl) {
              rememberAuthorizeUrl(err.authorizeUrl);
            }
            throw err;
          }
          if (isTransientNetworkError(err)) throw err;
          throw err instanceof Error
            ? err
            : new Error("Envoi audio impossible (réseau).");
        }
        const json = await readJsonResponse<PartResponse>(
          res,
          "Diarisation audio impossible",
        );
        if (!res.ok) {
          if (res.status === 413) {
            throw new Error(
              json.error ||
                "Fichier trop lourd pour la passerelle (413). Nouvel essai avec morceaux plus petits…",
            );
          }
          if (res.status === 429) {
            throw new Error(
              json.error ||
                `Limite d’envoi fragmenté (${i + 1}/${total} morceaux). Attendez 1 min puis réimportez le même fichier Plaud.`,
            );
          }
          throw new Error(
            json.error ||
              json.detail ||
              `Diarisation audio impossible (${res.status}, morceau ${i + 1}/${total}).`,
          );
        }
        return json;
      },
      {
        maxAttempts: 5,
        onWaiting: ({ attempt, hidden }) => {
          opts.onProgress?.(
            hidden
              ? `Écran verrouillé — reprise au déverrouillage (essai ${attempt})…`
              : `Connexion instable — nouvel essai ${attempt}…`,
          );
        },
      },
    );

    if (!isLast) continue;
    prepared = data;
  }

  // Short audio: run returned full narration already.
  if (prepared?.result && prepared.markdown) {
    return {
      result: prepared.result,
      markdown: prepared.markdown,
      method: prepared.method || "gpt-4o-transcribe-diarize",
      precision: Boolean(prepared.precision),
    };
  }
  if (prepared?.raw?.length && !prepared.prepared) {
    const result = buildDiarizationResult({
      title: opts.title,
      createdAt,
      method: prepared.method || "gpt-4o-transcribe-diarize",
      raw: prepared.raw,
    });
    const turns = resultToTurns(result).map((t) => ({
      speaker: t.speaker,
      text: t.text,
    }));
    return {
      result,
      markdown: turnsToMarkdown({ title: opts.title, createdAt, turns }),
      method: result.method,
      precision: false,
    };
  }

  const partCount = prepared?.partCount || 0;
  const wavUploadId = prepared?.uploadId || uploadId;
  const partStartsSec = prepared?.partStartsSec || [];
  const overlapSec = prepared?.overlapSec || 0;
  if (!prepared?.prepared || partCount < 1) {
    throw new Error(
      prepared?.error ||
        "Préparation audio incomplète. Réessayez ou exportez en WAV depuis Plaud.",
    );
  }

  opts.onProgress?.(
    `Diarisation OpenAI · ${partCount} parties (requêtes courtes)…`,
  );
  const partRaws: RawDiarizedSegment[][] = [];
  for (let i = 0; i < partCount; i++) {
    opts.onProgress?.(`Diarisation ${i + 1}/${partCount}…`);
    const form = new FormData();
    form.append("title", opts.title);
    form.append("createdAt", createdAt);
    form.append("engine", opts.engine);
    form.append("phase", "part");
    form.append("uploadId", wavUploadId);
    form.append("chunkIndex", String(i));
    form.append("chunkTotal", String(partCount));

    const data = await withBackgroundRetries(
      async () => {
        const res = await apiFetch("/api/diarize-audio", {
          method: "POST",
          body: form,
          timeoutMs: RUN_POST_TIMEOUT_MS,
        });
        const json = await readJsonResponse<PartResponse>(
          res,
          "Diarisation partie impossible",
        );
        if (!res.ok) {
          throw new Error(
            json.error ||
              json.detail ||
              `Diarisation partie ${i + 1}/${partCount} échouée (${res.status}).`,
          );
        }
        return json;
      },
      {
        maxAttempts: 4,
        onWaiting: ({ attempt }) => {
          opts.onProgress?.(
            `Partie ${i + 1}/${partCount} — nouvel essai ${attempt}…`,
          );
        },
      },
    );
    partRaws.push(data.raw || []);
  }

  const halfOverlap = overlapSec / 2;
  const raw: RawDiarizedSegment[] = [];
  for (let i = 0; i < partRaws.length; i++) {
    const off = partStartsSec[i] ?? 0;
    for (const s of partRaws[i]!) {
      const localStart = s.start ?? 0;
      if (i > 0 && halfOverlap > 0 && localStart < halfOverlap) continue;
      const text = (s.text || "").trim();
      if (!text) continue;
      raw.push({
        speaker: s.speaker,
        text,
        start: localStart + off,
        end: (s.end ?? s.start ?? 0) + off,
        confidence: s.confidence,
      });
    }
  }
  if (!raw.length) {
    throw new Error(
      "OpenAI n’a détecté aucune parole (fichier trop court, silence, ou séance trop bruitée). Réessayez avec un enregistrement plus long, ou exportez en WAV depuis Plaud.",
    );
  }
  const result = buildDiarizationResult({
    title: opts.title,
    createdAt,
    method: "gpt-4o-transcribe-diarize",
    raw,
  });
  const turns = resultToTurns(result).map((t) => ({
    speaker: t.speaker,
    text: t.text,
  }));
  return {
    result,
    markdown: turnsToMarkdown({ title: opts.title, createdAt, turns }),
    method: result.method,
    precision: false,
  };
}

async function postOnePartOnce(opts: {
  part: File;
  title: string;
  createdAt: string;
  engine: DiarizeEngine;
}): Promise<PartResponse> {
  const form = new FormData();
  form.append("title", opts.title);
  form.append("createdAt", opts.createdAt);
  form.append("engine", opts.engine);
  form.append("audio", opts.part, opts.part.name || "part.wav");

  let res: Response;
  try {
    // credentials:include + Accept:application/json + redirect:manual
    // (apiFetch) — private-app HTML login must not poison JSON parses.
    res = await apiFetch("/api/diarize-audio", {
      method: "POST",
      body: form,
      timeoutMs: RUN_POST_TIMEOUT_MS,
    });
  } catch (err) {
    // Auth gate / opaque redirect — do not retry as a flaky network blip.
    if (isAuthSessionError(err)) {
      if (err instanceof AuthSessionError && err.authorizeUrl) {
        rememberAuthorizeUrl(err.authorizeUrl);
      }
      throw err;
    }
    if (
      err instanceof Error &&
      /Délai dépassé en attendant le serveur/i.test(err.message)
    ) {
      throw err;
    }
    // Keep TypeError / Load failed so withBackgroundRetries can retry.
    if (isTransientNetworkError(err)) throw err;
    throw err instanceof Error
      ? err
      : new Error("Envoi audio impossible (réseau).");
  }
  const data = await readJsonResponse<PartResponse>(
    res,
    "Diarisation impossible",
  );
  if (!res.ok) {
    if (res.status === 429) {
      throw new Error(
        data.error ||
          "Trop de parties envoyées d’un coup. Attendez une minute puis réessayez.",
      );
    }
    if (res.status === 413) {
      throw new Error(
        data.error ||
          "Fichier trop lourd pour la passerelle (413). Nouvel essai avec morceaux plus petits…",
      );
    }
    throw new Error(data.error || `Diarisation impossible (${res.status})`);
  }
  return data;
}

/** Post one part with Safari-friendly retries on Load failed / tab background. */
async function postOnePart(opts: {
  part: File;
  title: string;
  createdAt: string;
  engine: DiarizeEngine;
  onWaiting?: (msg: string) => void;
}): Promise<PartResponse> {
  try {
    return await withBackgroundRetries(() => postOnePartOnce(opts), {
      maxAttempts: 5,
      onWaiting: ({ attempt, hidden }) => {
        opts.onWaiting?.(
          hidden
            ? `Écran verrouillé — reprise au déverrouillage (essai ${attempt})…`
            : `Connexion instable — nouvel essai ${attempt}…`,
        );
      },
    });
  } catch (err) {
    if (isAuthSessionError(err)) throw err;
    if (isTransientNetworkError(err)) {
      throw new Error(
        "Connexion interrompue (Safari). Gardez l’écran allumé et réimportez le fichier Plaud.",
      );
    }
    throw err;
  }
}

async function diarizePartWith413Retry(opts: {
  part: File;
  title: string;
  createdAt: string;
  engine: DiarizeEngine;
  onWaiting?: (msg: string) => void;
}): Promise<PartResponse> {
  try {
    return await postOnePart(opts);
  } catch (err) {
    if (!is413(err)) throw err;
    const smaller = await ensureGatewayParts(
      opts.part,
      opts.part.name || "part.wav",
      CHUNK_RETRY_BYTES,
    );
    if (
      smaller.parts.length <= 1 &&
      smaller.parts[0] &&
      smaller.parts[0].size >= opts.part.size
    ) {
      throw new Error(
        "Fichier encore trop lourd après découpage (413). Réessayez avec un export WAV plus court.",
      );
    }
    // Sequential sub-parts; stitch with absolute starts when available.
    const raw: RawDiarizedSegment[] = [];
    let method = "";
    let precision = false;
    let maxEnd = 0;
    const halfOverlap = (smaller.overlapSec || 0) / 2;
    for (let i = 0; i < smaller.parts.length; i++) {
      const sub = smaller.parts[i]!;
      const base = smaller.partStartsSec[i] ?? 0;
      const data = await postOnePart({
        part: sub,
        title: opts.title,
        createdAt: opts.createdAt,
        engine: opts.engine,
        onWaiting: opts.onWaiting,
      });
      const segs = data.raw?.length
        ? data.raw
        : (data.result?.segments ?? []).map((s) => ({
            speaker: s.speakerId,
            text: s.text,
            start: s.start,
            end: s.end,
            confidence: s.confidence,
          }));
      for (const s of segs) {
        const localStart = s.start ?? 0;
        // Drop first half of overlap on later parts (previous part owns it).
        if (i > 0 && halfOverlap > 0 && localStart < halfOverlap) continue;
        const start = localStart + base;
        const end = (s.end ?? s.start ?? 0) + base;
        raw.push({
          speaker: s.speaker || "A",
          text: s.text || "",
          start,
          end,
          confidence: s.confidence,
        });
        maxEnd = Math.max(maxEnd, end);
      }
      method = data.method || method;
      precision = Boolean(data.precision) || precision;
    }
    return { raw, method, precision, durationSec: maxEnd };
  }
}

async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  onProgress?: (done: number, total: number) => void,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let done = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        results[i] = await fn(items[i]!, i);
        done += 1;
        onProgress?.(done, items.length);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/**
 * Diarize every chunk in parallel (capped), stitch by absolute timestamps.
 * Overlap zones: later parts drop the first half of the overlap window.
 * MP3 server pipeline: reassembly + ffmpeg (no client Web Audio).
 */
export async function diarizePartsParallel(opts: {
  parts: File[];
  title: string;
  engine: DiarizeEngine;
  onProgress?: (msg: string) => void;
  partStartsSec?: number[];
  overlapSec?: number;
  method?: GatewayParts["method"];
  /** Plaud container before opaque `.bin` chunk names (required for ffmpeg). */
  originalName?: string;
  originalMime?: string;
}): Promise<{
  result: DiarizationResult;
  markdown: string;
  method: string;
  precision: boolean;
}> {
  // Compressed (phone opaque or whole ≤ gateway): stage/prepare then short
  // phase=part OpenAI calls — never one mega run the host kills with HTML 502.
  const wholeCompressed =
    opts.method === "whole" &&
    opts.parts.length >= 1 &&
    opts.parts.some((p) =>
      looksCompressedUploadName(p.name || "", p.type || ""),
    );
  if (opts.method === "server-mp3" || wholeCompressed) {
    const named = opts.parts.find((p) =>
      looksCompressedUploadName(p.name || "", p.type || ""),
    );
    try {
      return await diarizeServerMp3Parts({
        parts: opts.parts,
        title: opts.title,
        engine: opts.engine,
        onProgress: opts.onProgress,
        originalName: opts.originalName || named?.name,
        originalMime: opts.originalMime || named?.type,
      });
    } catch (err) {
      if (!is413(err)) throw err;
      opts.onProgress?.(
        "Passerelle 413 — nouvel essai avec morceaux WAV plus petits…",
      );
      const merged = new Blob(opts.parts, {
        type: named?.type || "application/octet-stream",
      });
      // Prefer WebAudio re-prepare over opaque restage.
      const smaller = await ensureGatewayParts(
        merged,
        named?.name || opts.parts[0]?.name || "audio.bin",
        CHUNK_RETRY_BYTES,
      );
      if (smaller.method === "server-mp3") {
        return diarizeServerMp3Parts({
          parts: smaller.parts,
          title: opts.title,
          engine: opts.engine,
          onProgress: opts.onProgress,
          originalName: opts.originalName || named?.name,
          originalMime: opts.originalMime || named?.type,
        });
      }
      return diarizePartsParallel({
        ...opts,
        parts: smaller.parts,
        partStartsSec: smaller.partStartsSec,
        overlapSec: smaller.overlapSec,
        method: smaller.method,
      });
    }
  }

  const createdAt = new Date().toISOString();
  const engineLabel =
    opts.engine === "precision" ? "pyannote" : "OpenAI";
  const overlapSec = opts.overlapSec ?? 0;
  const halfOverlap = overlapSec / 2;

  opts.onProgress?.(
    opts.parts.length > 1
      ? `Diarisation parallèle · ${opts.parts.length} parties (${engineLabel})…`
      : `Diarisation (${engineLabel})…`,
  );

  // iPhone Safari: serialize uploads — parallel multipart POSTs are more likely
  // to hit the private-app HTML/401 gate when the session cookie is fragile.
  const concurrency = isAppleWebKit() ? 1 : DIARIZE_PARALLEL;

  const partResults = await mapPool(
    opts.parts,
    concurrency,
    async (part) =>
      diarizePartWith413Retry({
        part,
        title: opts.title,
        createdAt,
        engine: opts.engine,
        onWaiting: opts.onProgress,
      }),
    (done, total) => {
      if (total > 1) {
        opts.onProgress?.(
          `Diarisation ${done}/${total} parties (${engineLabel})…`,
        );
      }
    },
  );

  // Prefer absolute part starts from the WAV/WebAudio plan; fall back to
  // cumulative durations when starts are missing (legacy / single part).
  const fallbackDurations = partResults.map((data) => {
    if (data.durationSec && data.durationSec > 0) return data.durationSec;
    const segs = data.raw?.length
      ? data.raw
      : (data.result?.segments ?? []).map((s) => ({
          end: s.end,
          start: s.start,
        }));
    return segs.reduce((m, s) => Math.max(m, s.end ?? s.start ?? 0), 0) || 60;
  });
  let cursor = 0;
  const offsets = partResults.map((_, i) => {
    if (opts.partStartsSec && opts.partStartsSec[i] != null) {
      return opts.partStartsSec[i]!;
    }
    const off = cursor;
    cursor += Math.max(0, fallbackDurations[i]! - overlapSec);
    return off;
  });

  const stitched: RawDiarizedSegment[] = [];
  let method = "";
  let precision = false;

  for (let i = 0; i < partResults.length; i++) {
    const data = partResults[i]!;
    const off = offsets[i]!;
    const segs: RawDiarizedSegment[] = data.raw?.length
      ? data.raw
      : (data.result?.segments ?? []).map((s) => {
          const label =
            data.result?.speakers.find((sp) => sp.id === s.speakerId)?.label ||
            s.speakerId;
          return {
            speaker: label,
            text: s.text,
            start: s.start,
            end: s.end,
            confidence: s.confidence,
          };
        });

    for (const s of segs) {
      const localStart = s.start ?? 0;
      if (i > 0 && halfOverlap > 0 && localStart < halfOverlap) continue;
      const rawSp = (s.speaker || "A").trim();
      const speaker = rawSp.replace(/^\d+:/, "") || "A";
      const text = (s.text || "").trim();
      if (!text) continue;
      stitched.push({
        speaker,
        text,
        start: localStart + off,
        end: (s.end ?? s.start ?? 0) + off,
        confidence: s.confidence,
      });
    }
    method = data.method || method;
    precision = Boolean(data.precision) || precision;
  }

  if (!stitched.length) {
    throw new Error("Diarisation vide.");
  }

  const result = buildDiarizationResult({
    title: opts.title,
    createdAt,
    method: method || (opts.engine === "precision" ? "pyannote-whisperx" : "gpt-4o-transcribe-diarize"),
    raw: stitched,
  });
  const turns = resultToTurns(result).map((t) => ({
    speaker: t.speaker,
    text: t.text,
  }));
  const markdown = turnsToMarkdown({
    title: opts.title,
    createdAt,
    turns,
  });

  return { result, markdown, method: result.method, precision };
}
