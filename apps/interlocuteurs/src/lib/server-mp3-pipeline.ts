/**
 * Server path for Plaud MP3 (and other compressed audio):
 * stage opaque byte chunks → reassemble → ffmpeg PCM WAV 16 kHz mono →
 * RIFF-split with overlap → OpenAI diarize → stitch.
 *
 * Never trusts client-only decode; never sends raw MPEG frame-slices to OpenAI.
 *
 * Security: staging is bound to the signed-in viewer (`sub`), capped in
 * bytes/parts, short TTL, cleaned on run complete/fail.
 */

import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHUNK_OVERLAP_SECONDS,
  GATEWAY_MAX_BYTES,
  OPENAI_WAV_PART_BYTES,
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

/**
 * SECURITY HARD CAPS — staged compressed audio (Plaud MP3/M4A/…).
 * NEVER allow 400 parts or ~1 GB staging. Literals duplicated in the route.
 * - total bytes ≤ 83886080 (80 Mo) — long Plaud sessions at ~128 kbps
 * - parts ≤ 160 (512 KiB gateway → need more parts than the old 40×3 Mo scheme)
 * - part ≤ GATEWAY (512 KiB)
 * - uploads per viewer ≤ 2
 * - TTL 10 minutes
 * - path always includes sanitized identity.sub
 */
export const STAGE_MAX_TOTAL_BYTES = 80 * 1024 * 1024; // 83886080
export const STAGE_MAX_PARTS = 160; // hard ceiling — not 400 / not unbounded
export const STAGE_MAX_PART_BYTES = GATEWAY_MAX_BYTES; // ≤ 512 * 1024
/** Short TTL — incomplete uploads vanish quickly (not 30 minutes). */
export const STAGE_TTL_MS = 10 * 60 * 1000;
/** Concurrent in-flight uploadIds per viewer. */
export const STAGE_MAX_UPLOADS_PER_VIEWER = 4;

type StageMeta = {
  total: number;
  sub: string;
  createdAt: number;
  bytesSoFar: number;
  /** Original container name (audio.m4a, audio.flac…) for ffmpeg sniff fallback. */
  name?: string;
  mime?: string;
};

function safeSubDir(sub: string): string {
  const cleaned = sub.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  if (!cleaned) throw new Error("Identité viewer invalide pour le staging.");
  return cleaned;
}

function assertUploadId(uploadId: string): string {
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(uploadId)) {
    throw new Error("Identifiant d’upload invalide.");
  }
  return uploadId;
}

function viewerRoot(sub: string): string {
  return join(STAGE_ROOT, safeSubDir(sub));
}

function stageDir(sub: string, uploadId: string): string {
  return join(viewerRoot(sub), assertUploadId(uploadId));
}

async function ensureDir(path: string): Promise<void> {
  await fs.mkdir(path, { recursive: true });
}

async function dirSizeBytes(dir: string): Promise<number> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    let total = 0;
    for (const ent of entries) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) {
        total += await dirSizeBytes(p);
      } else if (ent.isFile()) {
        const st = await fs.stat(p);
        total += st.size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

async function countViewerUploads(sub: string): Promise<number> {
  try {
    const root = viewerRoot(sub);
    const entries = await fs.readdir(root, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).length;
  } catch {
    return 0;
  }
}

async function readMeta(dir: string): Promise<StageMeta | null> {
  try {
    return JSON.parse(
      await fs.readFile(join(dir, "meta.json"), "utf8"),
    ) as StageMeta;
  } catch {
    return null;
  }
}

async function writeMeta(dir: string, meta: StageMeta): Promise<void> {
  await fs.writeFile(join(dir, "meta.json"), JSON.stringify(meta));
}

/** Best-effort cleanup of stale staging dirs (all viewers). */
export async function sweepStaleStages(): Promise<void> {
  try {
    await ensureDir(STAGE_ROOT);
    const viewers = await fs.readdir(STAGE_ROOT, { withFileTypes: true });
    const now = Date.now();
    await Promise.all(
      viewers.map(async (viewer) => {
        if (!viewer.isDirectory()) return;
        const vdir = join(STAGE_ROOT, viewer.name);
        let uploads: { name: string; isDirectory: () => boolean }[];
        try {
          uploads = await fs.readdir(vdir, { withFileTypes: true });
        } catch {
          return;
        }
        await Promise.all(
          uploads.map(async (ent) => {
            if (!ent.isDirectory()) return;
            const dir = join(vdir, ent.name);
            try {
              const meta = await readMeta(dir);
              const st = await fs.stat(dir);
              const age = now - (meta?.createdAt ?? st.mtimeMs);
              if (age > STAGE_TTL_MS) {
                await fs.rm(dir, { recursive: true, force: true });
              }
            } catch {
              /* ignore */
            }
          }),
        );
        // Drop empty viewer dirs.
        try {
          const left = await fs.readdir(vdir);
          if (!left.length) await fs.rmdir(vdir).catch(() => undefined);
        } catch {
          /* ignore */
        }
      }),
    );
  } catch {
    /* ignore */
  }
}

/**
 * Assert the signed-in viewer owns this uploadId (or it does not exist yet).
 * Throws FR Error on mismatch.
 */
export async function assertStageOwner(
  sub: string,
  uploadId: string,
): Promise<StageMeta | null> {
  const dir = stageDir(sub, uploadId);
  const meta = await readMeta(dir);
  if (!meta) return null;
  if (meta.sub !== sub) {
    throw new Error(
      "Ce dépôt MP3 appartient à une autre session. Réimportez le fichier.",
    );
  }
  return meta;
}

export async function stageAudioChunk(opts: {
  sub: string;
  uploadId: string;
  chunkIndex: number;
  chunkTotal: number;
  bytes: Uint8Array;
  /** Original filename / mime — preserved across opaque chunks for ffmpeg. */
  filename?: string;
  mime?: string;
}): Promise<{ staged: number; total: number; bytesSoFar: number }> {
  const { sub, uploadId, chunkIndex, chunkTotal, bytes } = opts;
  if (!sub?.trim()) {
    throw new Error("Session requise pour l’envoi MP3 fragmenté.");
  }
  if (
    !Number.isInteger(chunkIndex) ||
    !Number.isInteger(chunkTotal) ||
    chunkTotal < 1 ||
    chunkTotal > STAGE_MAX_PARTS ||
    chunkIndex < 0 ||
    chunkIndex >= chunkTotal
  ) {
    throw new Error(
      `Index de morceau MP3 invalide (max ${STAGE_MAX_PARTS} parties).`,
    );
  }
  if (!bytes.length) {
    throw new Error("Morceau MP3 vide.");
  }
  if (bytes.length > STAGE_MAX_PART_BYTES) {
    throw new Error(
      `Morceau trop volumineux (max ${Math.round(STAGE_MAX_PART_BYTES / 1024)} Ko).`,
    );
  }

  await sweepStaleStages();
  const dir = stageDir(sub, uploadId);
  let meta = await readMeta(dir);

  if (meta && meta.sub !== sub) {
    throw new Error(
      "Ce dépôt MP3 appartient à une autre session. Réimportez le fichier.",
    );
  }

  if (!meta) {
    // Drop oldest incomplete uploads so retries never sticky-413 at the cap.
    let open = await countViewerUploads(sub);
    while (open >= STAGE_MAX_UPLOADS_PER_VIEWER) {
      const root = viewerRoot(sub);
      let oldestName: string | null = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      try {
        const entries = await fs.readdir(root, { withFileTypes: true });
        for (const ent of entries) {
          if (!ent.isDirectory()) continue;
          if (ent.name === assertUploadId(uploadId)) continue;
          const m = await readMeta(join(root, ent.name));
          const created = m?.createdAt ?? 0;
          if (created < oldestAt) {
            oldestAt = created;
            oldestName = ent.name;
          }
        }
      } catch {
        break;
      }
      if (!oldestName) break;
      await clearStagedAudio(sub, oldestName);
      open = await countViewerUploads(sub);
    }
    open = await countViewerUploads(sub);
    if (open >= STAGE_MAX_UPLOADS_PER_VIEWER) {
      throw new Error(
        `Trop d’envois audio en cours (max ${STAGE_MAX_UPLOADS_PER_VIEWER}). Attendez la fin ou réessayez dans une minute.`,
      );
    }
    const viewerBytes = await dirSizeBytes(viewerRoot(sub));
    if (viewerBytes + bytes.length > STAGE_MAX_TOTAL_BYTES) {
      throw new Error(
        `Quota disque staging dépassé (max ${Math.round(STAGE_MAX_TOTAL_BYTES / (1024 * 1024))} Mo). Réimportez un fichier plus court.`,
      );
    }
    await ensureDir(dir);
    meta = {
      total: chunkTotal,
      sub,
      createdAt: Date.now(),
      bytesSoFar: 0,
      name: opts.filename?.trim() || undefined,
      mime: opts.mime?.trim() || undefined,
    };
  } else {
    if (meta.total !== chunkTotal) {
      throw new Error("Nombre de morceaux MP3 incohérent — réimportez.");
    }
    if (!meta.name && opts.filename?.trim()) meta.name = opts.filename.trim();
    if (!meta.mime && opts.mime?.trim()) meta.mime = opts.mime.trim();
    const age = Date.now() - meta.createdAt;
    if (age > STAGE_TTL_MS) {
      await clearStagedAudio(sub, uploadId);
      throw new Error(
        "Upload MP3 expiré. Réimportez le fichier (garder l’écran allumé).",
      );
    }
  }

  if (meta.bytesSoFar + bytes.length > STAGE_MAX_TOTAL_BYTES) {
    throw new Error(
      `Fichier MP3 trop volumineux pour l’envoi fragmenté (max ${Math.round(STAGE_MAX_TOTAL_BYTES / (1024 * 1024))} Mo). Exportez un fichier plus court, ou en WAV mono 16 kHz depuis Plaud.`,
    );
  }

  const partPath = join(dir, `${String(chunkIndex).padStart(4, "0")}.part`);
  // Overwrite same index is OK (retry); adjust bytesSoFar if replacing.
  let replaced = 0;
  try {
    const prev = await fs.stat(partPath);
    replaced = prev.size;
  } catch {
    /* new part */
  }

  await writeMeta(dir, meta);
  await fs.writeFile(partPath, bytes);
  meta.bytesSoFar = Math.max(0, meta.bytesSoFar - replaced) + bytes.length;
  meta.total = chunkTotal;
  await writeMeta(dir, meta);

  const parts = (await fs.readdir(dir)).filter((n) => n.endsWith(".part"));
  if (parts.length > STAGE_MAX_PARTS) {
    await clearStagedAudio(sub, uploadId);
    throw new Error(
      `Trop de morceaux MP3 (max ${STAGE_MAX_PARTS}). Réimportez un fichier plus court.`,
    );
  }

  return {
    staged: parts.length,
    total: chunkTotal,
    bytesSoFar: meta.bytesSoFar,
  };
}

export async function readStagedAudio(
  sub: string,
  uploadId: string,
): Promise<{
  bytes: Uint8Array;
  chunkTotal: number;
  filename?: string;
  mime?: string;
}> {
  const dir = stageDir(sub, uploadId);
  const meta = await assertStageOwner(sub, uploadId);
  if (!meta) {
    throw new Error(
      "Upload MP3 incomplet ou expiré. Réimportez le fichier (garder l’écran allumé).",
    );
  }
  if (meta.bytesSoFar > STAGE_MAX_TOTAL_BYTES || meta.total > STAGE_MAX_PARTS) {
    await clearStagedAudio(sub, uploadId);
    throw new Error(
      `Fichier MP3 hors limites (max ${Math.round(STAGE_MAX_TOTAL_BYTES / (1024 * 1024))} Mo, ${STAGE_MAX_PARTS} parties).`,
    );
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for (let i = 0; i < meta.total; i++) {
    const path = join(dir, `${String(i).padStart(4, "0")}.part`);
    try {
      const buf = await fs.readFile(path);
      totalBytes += buf.length;
      if (totalBytes > STAGE_MAX_TOTAL_BYTES) {
        await clearStagedAudio(sub, uploadId);
        throw new Error(
          `Fichier MP3 trop volumineux (max ${Math.round(STAGE_MAX_TOTAL_BYTES / (1024 * 1024))} Mo).`,
        );
      }
      chunks.push(buf);
    } catch (err) {
      if (err instanceof Error && /trop volumineux|hors limites/i.test(err.message)) {
        throw err;
      }
      throw new Error(
        `Morceau MP3 manquant (${i + 1}/${meta.total}). Réimportez le fichier.`,
      );
    }
  }
  return {
    bytes: new Uint8Array(Buffer.concat(chunks)),
    chunkTotal: meta.total,
    filename: meta.name,
    mime: meta.mime,
  };
}

export async function clearStagedAudio(
  sub: string,
  uploadId: string,
): Promise<void> {
  try {
    // Only delete under this viewer's tree (path includes safeSubDir(sub)).
    await fs.rm(stageDir(sub, uploadId), { recursive: true, force: true });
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
  if (bytes.length > STAGE_MAX_TOTAL_BYTES) {
    throw new Error(
      `Audio trop volumineux après réception (max ${Math.round(STAGE_MAX_TOTAL_BYTES / (1024 * 1024))} Mo).`,
    );
  }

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

  // OpenAI path is server-side — use WAV part budget, NOT the apps gateway cap.
  const budget = OPENAI_WAV_PART_BYTES;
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
  if (opts.bytes.length > STAGE_MAX_TOTAL_BYTES) {
    throw new Error(
      `Audio trop volumineux (max ${Math.round(STAGE_MAX_TOTAL_BYTES / (1024 * 1024))} Mo).`,
    );
  }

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
    throw new Error(
      "Aucun segment locuteur détecté après conversion audio (ffmpeg).",
    );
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
