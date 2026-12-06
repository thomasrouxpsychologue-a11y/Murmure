/**
 * Server path for Plaud MP3 (and other compressed audio):
 * stage opaque byte chunks → reassemble → ffmpeg PCM WAV 16 kHz mono →
 * RIFF-split with overlap → OpenAI diarize → stitch.
 *
 * Never trusts client-only decode; never sends raw MPEG frame-slices to OpenAI.
 */

import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHUNK_OVERLAP_SECONDS,
  CHUNK_PART_BYTES,
  GATEWAY_MAX_BYTES,
} from "./audio-limits";
import { buildDiarizationResult, resultToTurns } from "./diarization-build";
import type { RawDiarizedSegment } from "./diarization-types";
import { turnsToMarkdown } from "./diarize-md";
import {
  needsOpenAiNormalize,
  normalizeToPcmWav16k,
} from "./ffmpeg-normalize";
import { whisperTranscribeDiarized } from "./openai";
import { planWavChunks } from "./wav-split";

const STAGE_ROOT = join(tmpdir(), "interlocuteurs-mp3-stage");
const STAGE_TTL_MS = 30 * 60 * 1000;

function stageDir(uploadId: string): string {
  // Strict id — path traversal safe.
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(uploadId)) {
    throw new Error("Identifiant d’upload invalide.");
  }
  return join(STAGE_ROOT, uploadId);
}

async function ensureStageRoot(): Promise<void> {
  await fs.mkdir(STAGE_ROOT, { recursive: true });
}

/** Best-effort cleanup of stale staging dirs. */
export async function sweepStaleStages(): Promise<void> {
  try {
    await ensureStageRoot();
    const entries = await fs.readdir(STAGE_ROOT, { withFileTypes: true });
    const now = Date.now();
    await Promise.all(
      entries.map(async (ent) => {
        if (!ent.isDirectory()) return;
        const dir = join(STAGE_ROOT, ent.name);
        try {
          const st = await fs.stat(dir);
          if (now - st.mtimeMs > STAGE_TTL_MS) {
            await fs.rm(dir, { recursive: true, force: true });
          }
        } catch {
          /* ignore */
        }
      }),
    );
  } catch {
    /* ignore */
  }
}

export async function stageAudioChunk(opts: {
  uploadId: string;
  chunkIndex: number;
  chunkTotal: number;
  bytes: Uint8Array;
}): Promise<{ staged: number; total: number }> {
  const { uploadId, chunkIndex, chunkTotal, bytes } = opts;
  if (
    !Number.isInteger(chunkIndex) ||
    !Number.isInteger(chunkTotal) ||
    chunkTotal < 1 ||
    chunkTotal > 400 ||
    chunkIndex < 0 ||
    chunkIndex >= chunkTotal
  ) {
    throw new Error("Index de morceau MP3 invalide.");
  }
  if (!bytes.length) {
    throw new Error("Morceau MP3 vide.");
  }
  if (bytes.length > GATEWAY_MAX_BYTES) {
    throw new Error(
      `Morceau trop volumineux (max ${Math.round(GATEWAY_MAX_BYTES / (1024 * 1024))} Mo).`,
    );
  }

  await sweepStaleStages();
  const dir = stageDir(uploadId);
  await fs.mkdir(dir, { recursive: true });
  const metaPath = join(dir, "meta.json");
  let meta: { total: number; name?: string } = { total: chunkTotal };
  try {
    meta = {
      ...meta,
      ...(JSON.parse(await fs.readFile(metaPath, "utf8")) as object),
      total: chunkTotal,
    };
  } catch {
    /* first chunk */
  }
  await fs.writeFile(metaPath, JSON.stringify(meta));
  await fs.writeFile(
    join(dir, `${String(chunkIndex).padStart(4, "0")}.part`),
    bytes,
  );

  const parts = (await fs.readdir(dir)).filter((n) => n.endsWith(".part"));
  return { staged: parts.length, total: chunkTotal };
}

export async function readStagedAudio(uploadId: string): Promise<{
  bytes: Uint8Array;
  chunkTotal: number;
}> {
  const dir = stageDir(uploadId);
  let meta: { total: number };
  try {
    meta = JSON.parse(await fs.readFile(join(dir, "meta.json"), "utf8")) as {
      total: number;
    };
  } catch {
    throw new Error(
      "Upload MP3 incomplet ou expiré. Réimportez le fichier (garder l’écran allumé).",
    );
  }
  const chunks: Buffer[] = [];
  for (let i = 0; i < meta.total; i++) {
    const path = join(dir, `${String(i).padStart(4, "0")}.part`);
    try {
      chunks.push(await fs.readFile(path));
    } catch {
      throw new Error(
        `Morceau MP3 manquant (${i + 1}/${meta.total}). Réimportez le fichier.`,
      );
    }
  }
  return {
    bytes: new Uint8Array(Buffer.concat(chunks)),
    chunkTotal: meta.total,
  };
}

export async function clearStagedAudio(uploadId: string): Promise<void> {
  try {
    await fs.rm(stageDir(uploadId), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/**
 * ffmpeg → PCM WAV 16 kHz mono when needed, then split under gateway budget.
 */
export async function normalizeAndSplitForOpenAi(
  bytes: Uint8Array,
  filename: string,
  mime: string,
): Promise<{
  parts: File[];
  partStartsSec: number[];
  overlapSec: number;
  normalized: boolean;
}> {
  let name = filename || "audio.mp3";
  let type = mime || "application/octet-stream";
  let pcm = bytes;
  let normalized = false;

  if (needsOpenAiNormalize(pcm, name, type)) {
    const converted = await normalizeToPcmWav16k(pcm, name);
    if (!converted) {
      throw new Error(
        "ffmpeg indisponible sur le serveur — impossible de convertir ce MP3 en WAV. Réessayez plus tard, ou exportez en WAV mono 16 kHz depuis Plaud.",
      );
    }
    pcm = converted.bytes;
    name = converted.filename;
    type = converted.mime;
    normalized = true;
  }

  const budget = Math.min(CHUNK_PART_BYTES, GATEWAY_MAX_BYTES - 64 * 1024);
  const plan = planWavChunks(pcm, budget, CHUNK_OVERLAP_SECONDS);
  const parts = plan.chunks.map(
    (c, i) =>
      new File([c], `part-${String(i + 1).padStart(3, "0")}.wav`, {
        type: "audio/wav",
      }),
  );
  return {
    parts,
    partStartsSec: plan.startsSec,
    overlapSec: plan.overlapSec,
    normalized,
  };
}

function stitchOpenAiParts(
  partResults: {
    segments: RawDiarizedSegment[];
    method?: string;
  }[],
  partStartsSec: number[],
  overlapSec: number,
): RawDiarizedSegment[] {
  const halfOverlap = (overlapSec || 0) / 2;
  const stitched: RawDiarizedSegment[] = [];
  for (let i = 0; i < partResults.length; i++) {
    const off = partStartsSec[i] ?? 0;
    for (const s of partResults[i]!.segments) {
      const localStart = s.start ?? 0;
      if (i > 0 && halfOverlap > 0 && localStart < halfOverlap) continue;
      const text = (s.text || "").trim();
      if (!text) continue;
      const rawSp = (s.speaker || "A").trim().replace(/^\d+:/, "") || "A";
      stitched.push({
        speaker: `${i}:${rawSp}`,
        text,
        start: localStart + off,
        end: (s.end ?? s.start ?? 0) + off,
        confidence: s.confidence,
      });
    }
  }
  return stitched;
}

/**
 * Full server pipeline for one MP3 (or other compressed) buffer.
 */
export async function diarizeCompressedAudioBuffer(opts: {
  bytes: Uint8Array;
  filename: string;
  mime?: string;
  title: string;
  createdAt?: string;
}): Promise<{
  markdown: string;
  result: ReturnType<typeof buildDiarizationResult>;
  raw: RawDiarizedSegment[];
  method: string;
  precision: boolean;
  durationSec: number;
  parts: number;
  normalized: boolean;
}> {
  const split = await normalizeAndSplitForOpenAi(
    opts.bytes,
    opts.filename,
    opts.mime || "audio/mpeg",
  );

  const partResults: {
    segments: RawDiarizedSegment[];
    method?: string;
  }[] = [];
  const method = "gpt-4o-transcribe-diarize";

  for (let i = 0; i < split.parts.length; i++) {
    const file = split.parts[i]!;
    const { segments } = await whisperTranscribeDiarized(file);
    partResults.push({
      segments: segments.map((s) => ({
        speaker: s.speaker,
        text: s.text,
        start: s.start,
        end: s.end,
        confidence: s.confidence,
      })),
      method,
    });
  }

  const raw = stitchOpenAiParts(
    partResults,
    split.partStartsSec,
    split.overlapSec,
  );
  if (!raw.length) {
    throw new Error("Aucun segment locuteur détecté après conversion MP3.");
  }

  const result = buildDiarizationResult({
    title: opts.title,
    createdAt: opts.createdAt,
    method,
    raw,
  });
  const turns = resultToTurns(result).map((t) => ({
    speaker: t.speaker,
    text: t.text,
  }));
  const markdown = turnsToMarkdown({
    title: opts.title,
    createdAt: opts.createdAt,
    turns,
  });

  return {
    markdown,
    result,
    raw,
    method,
    precision: false,
    durationSec: result.durationSec,
    parts: split.parts.length,
    normalized: split.normalized,
  };
}
