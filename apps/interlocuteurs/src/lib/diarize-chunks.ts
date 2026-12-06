/**
 * Client: split → parallel diarize under gateway limits → stitch timeline.
 */

import {
  CHUNK_PART_BYTES,
  CHUNK_RETRY_BYTES,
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
import { prepareClientWhisperParts } from "./client-audio-chunk";
import { readJsonResponse } from "./http-json";
import {
  isTransientNetworkError,
  withBackgroundRetries,
} from "./transient-network";

export type DiarizeEngine = "precision" | "openai";

type PartResponse = {
  raw?: RawDiarizedSegment[];
  result?: DiarizationResult;
  method?: string;
  precision?: boolean;
  durationSec?: number;
  error?: string;
};

function is413(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /413|trop lourd|Payload Too Large|too large|passerelle/i.test(msg);
}

/** Ensure every part fits under the gateway body cap (re-split if needed). */
export async function ensureGatewayParts(
  blob: Blob,
  fileName: string,
  partBytes = CHUNK_PART_BYTES,
): Promise<File[]> {
  const budget = Math.min(partBytes, GATEWAY_MAX_BYTES - 64 * 1024);
  const prepared = await prepareClientWhisperParts(blob, fileName, {
    force: blob.size > budget,
    partBytes: budget,
  });
  const out: File[] = [];
  for (const p of prepared.parts) {
    if (p.size <= GATEWAY_MAX_BYTES) {
      out.push(p);
      continue;
    }
    const again = await prepareClientWhisperParts(p, p.name || fileName, {
      force: true,
      partBytes: Math.min(CHUNK_RETRY_BYTES, GATEWAY_MAX_BYTES - 64 * 1024),
    });
    for (const q of again.parts) {
      if (q.size > GATEWAY_MAX_BYTES) {
        throw new Error(
          "Impossible de découper sous la limite passerelle. Réessayez avec un fichier plus court (WAV/MP3 recommandés pour les très longs enregistrements).",
        );
      }
      out.push(q);
    }
  }
  return out.length ? out : prepared.parts;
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
    });
  } catch (err) {
    // Auth gate / opaque redirect — do not retry as a flaky network blip.
    if (isAuthSessionError(err)) {
      if (err instanceof AuthSessionError && err.authorizeUrl) {
        rememberAuthorizeUrl(err.authorizeUrl);
      }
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
    if (smaller.length <= 1 && smaller[0] && smaller[0].size >= opts.part.size) {
      throw new Error(
        "Fichier encore trop lourd après découpage (413). Réessayez avec un export plus court.",
      );
    }
    // Sequential sub-parts (already tiny); merge raw with local offsets.
    const raw: RawDiarizedSegment[] = [];
    let offset = 0;
    let method = "";
    let precision = false;
    for (let i = 0; i < smaller.length; i++) {
      const sub = smaller[i]!;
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
        raw.push({
          speaker: s.speaker || "A",
          text: s.text || "",
          start: (s.start ?? 0) + offset,
          end: (s.end ?? s.start ?? 0) + offset,
          confidence: s.confidence,
        });
      }
      const dur =
        data.durationSec ??
        segs.reduce((m, s) => Math.max(m, s.end ?? 0), 0);
      offset += dur > 0 ? dur : 45;
      method = data.method || method;
      precision = Boolean(data.precision) || precision;
    }
    return { raw, method, precision, durationSec: offset };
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
 * Diarize every chunk in parallel (capped), stitch continuous timeline.
 * Speakers: best-effort letter continuity (A/B/…) across chunks.
 */
export async function diarizePartsParallel(opts: {
  parts: File[];
  title: string;
  engine: DiarizeEngine;
  onProgress?: (msg: string) => void;
}): Promise<{
  result: DiarizationResult;
  markdown: string;
  method: string;
  precision: boolean;
}> {
  const createdAt = new Date().toISOString();
  const engineLabel =
    opts.engine === "precision" ? "pyannote" : "OpenAI";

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

  // Duration per part (for offsets) — prefer reported durationSec, else max end.
  const durations = partResults.map((data) => {
    if (data.durationSec && data.durationSec > 0) return data.durationSec;
    const segs = data.raw?.length
      ? data.raw
      : (data.result?.segments ?? []).map((s) => ({
          end: s.end,
          start: s.start,
        }));
    return segs.reduce((m, s) => Math.max(m, s.end ?? s.start ?? 0), 0) || 45;
  });

  let offset = 0;
  const offsets: number[] = [];
  for (let i = 0; i < durations.length; i++) {
    offsets.push(offset);
    offset += durations[i]!;
  }

  const stitched: RawDiarizedSegment[] = [];
  let method = "";
  let precision = false;

  for (let i = 0; i < partResults.length; i++) {
    const data = partResults[i]!;
    const off = offsets[i]!;
    const segs: RawDiarizedSegment[] = data.raw?.length
      ? data.raw
      : (data.result?.segments ?? []).map((s) => {
          // result segments use speakerId (spk_0) — recover label if possible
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
      // Continuity: strip part-prefixed keys; keep A/B/Locuteur letters stable.
      const rawSp = (s.speaker || "A").trim();
      const speaker = rawSp.replace(/^\d+:/, "") || "A";
      stitched.push({
        speaker,
        text: (s.text || "").trim(),
        start: (s.start ?? 0) + off,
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
