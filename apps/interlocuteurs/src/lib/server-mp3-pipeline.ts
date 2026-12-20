/**
 * Server path for Plaud compressed audio (stage/run + single-buffer):
 * reassembled bytes → ffmpeg PCM WAV 16 kHz mono → RIFF-split → OpenAI.
 *
 * Staging is shared SQL (Postgres when published via cursor-app.json;
 * PGlite locally). In-memory Map fails on multi-instance Cursor hosts —
 * stage POSTs and phase=run often land on different processes →
 * "Upload MP3 incomplet ou expiré" JSON 502.
 */

import {
  CHUNK_OVERLAP_SECONDS,
  GATEWAY_MAX_BYTES,
  OPENAI_WAV_PART_BYTES,
} from "./audio-limits";
import { sql } from "./db";
import { buildDiarizationResult, resultToTurns } from "./diarization-build";
import type { RawDiarizedSegment } from "./diarization-types";
import { turnsToMarkdown } from "./diarize-md";
import {
  needsOpenAiNormalize,
  normalizeToPcmWav16k,
} from "./ffmpeg-normalize";
import { whisperTranscribeDiarized } from "./openai";
import { planWavChunks } from "./wav-split";

/**
 * SECURITY HARD CAPS — staged compressed audio (Plaud MP3/M4A/…).
 * NEVER allow 400 parts or ~1 GB staging. Literals duplicated in the route.
 * - total bytes ≤ 83886080 (80 Mo)
 * - parts ≤ 160 (512 KiB gateway)
 * - part ≤ GATEWAY (512 KiB)
 * - uploads per viewer ≤ 4
 * - TTL 10 minutes
 */
export const STAGE_MAX_TOTAL_BYTES = 80 * 1024 * 1024; // 83886080
export const STAGE_MAX_PARTS = 160;
export const STAGE_MAX_PART_BYTES = GATEWAY_MAX_BYTES; // ≤ 512 * 1024
export const STAGE_TTL_MS = 10 * 60 * 1000;
export const STAGE_MAX_UPLOADS_PER_VIEWER = 4;

type StageMeta = {
  total: number;
  sub: string;
  createdAt: number;
  bytesSoFar: number;
  name?: string;
  mime?: string;
  kind?: string;
  metaJson?: string;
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

function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (Buffer.isBuffer(value)) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === "string") {
    // PGlite / some drivers may return hex `\x…` or base64 — prefer Buffer.
    return new Uint8Array(Buffer.from(value));
  }
  throw new Error("Données audio staging illisibles.");
}

function createdAtMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" || typeof value === "number") {
    const t = new Date(value).getTime();
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
}

async function viewerUploadCount(sub: string): Promise<number> {
  const rows = await sql<{ n: number | string }>(
    `select count(*)::int as n from audio_stage_uploads where sub = $1`,
    [sub],
  );
  return Number(rows[0]?.n ?? 0);
}

async function viewerBytes(sub: string): Promise<number> {
  const rows = await sql<{ total: number | string | null }>(
    `select coalesce(sum(octet_length(bytes)), 0)::bigint as total
     from audio_stage_parts where sub = $1`,
    [sub],
  );
  return Number(rows[0]?.total ?? 0);
}

async function uploadBytesSoFar(
  sub: string,
  uploadId: string,
): Promise<number> {
  const rows = await sql<{ total: number | string | null }>(
    `select coalesce(sum(octet_length(bytes)), 0)::bigint as total
     from audio_stage_parts where sub = $1 and upload_id = $2`,
    [sub, uploadId],
  );
  return Number(rows[0]?.total ?? 0);
}

async function loadUpload(
  sub: string,
  uploadId: string,
): Promise<StageMeta | null> {
  const rows = await sql<{
    sub: string;
    upload_id: string;
    chunk_total: number;
    filename: string | null;
    mime: string | null;
    created_at: unknown;
    kind: string | null;
    meta_json: string | null;
  }>(
    `select sub, upload_id, chunk_total, filename, mime, created_at, kind, meta_json
     from audio_stage_uploads where sub = $1 and upload_id = $2`,
    [sub, uploadId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    sub: row.sub,
    total: Number(row.chunk_total),
    createdAt: createdAtMs(row.created_at),
    bytesSoFar: await uploadBytesSoFar(sub, uploadId),
    name: row.filename || undefined,
    mime: row.mime || undefined,
    kind: row.kind || undefined,
    metaJson: row.meta_json || undefined,
  };
}

/** Best-effort cleanup of stale staging rows (TTL). */
export async function sweepStaleStages(): Promise<void> {
  const cutoff = new Date(Date.now() - STAGE_TTL_MS).toISOString();
  await sql(
    `delete from audio_stage_parts
     where (sub, upload_id) in (
       select sub, upload_id from audio_stage_uploads where created_at < $1::timestamptz
     )`,
    [cutoff],
  );
  await sql(
    `delete from audio_stage_uploads where created_at < $1::timestamptz`,
    [cutoff],
  );
}

export async function assertStageOwner(
  sub: string,
  uploadId: string,
): Promise<StageMeta | null> {
  const safeSub = safeSubDir(sub);
  const id = assertUploadId(uploadId);
  const meta = await loadUpload(safeSub, id);
  if (!meta) return null;
  if (meta.sub !== safeSub) {
    throw new Error(
      "Ce dépôt MP3 appartient à une autre session. Réimportez le fichier.",
    );
  }
  return meta;
}

async function deleteUpload(sub: string, uploadId: string): Promise<void> {
  await sql(
    `delete from audio_stage_parts where sub = $1 and upload_id = $2`,
    [sub, uploadId],
  );
  await sql(
    `delete from audio_stage_uploads where sub = $1 and upload_id = $2`,
    [sub, uploadId],
  );
}

async function evictOldestUploads(sub: string): Promise<void> {
  let open = await viewerUploadCount(sub);
  while (open >= STAGE_MAX_UPLOADS_PER_VIEWER) {
    const oldest = await sql<{ upload_id: string }>(
      `select upload_id from audio_stage_uploads
       where sub = $1 order by created_at asc limit 1`,
      [sub],
    );
    const id = oldest[0]?.upload_id;
    if (!id) break;
    await deleteUpload(sub, id);
    open = await viewerUploadCount(sub);
  }
}

export async function stageAudioChunk(opts: {
  sub: string;
  uploadId: string;
  chunkIndex: number;
  chunkTotal: number;
  bytes: Uint8Array;
  filename?: string;
  mime?: string;
}): Promise<{ staged: number; total: number; bytesSoFar: number }> {
  const sub = safeSubDir(opts.sub);
  const uploadId = assertUploadId(opts.uploadId);
  const { chunkIndex, chunkTotal, bytes } = opts;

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
  let meta = await loadUpload(sub, uploadId);

  if (!meta) {
    await evictOldestUploads(sub);
    if ((await viewerUploadCount(sub)) >= STAGE_MAX_UPLOADS_PER_VIEWER) {
      throw new Error(
        `Trop d’envois audio en cours (max ${STAGE_MAX_UPLOADS_PER_VIEWER}). Attendez la fin ou réessayez dans une minute.`,
      );
    }
    if ((await viewerBytes(sub)) + bytes.length > STAGE_MAX_TOTAL_BYTES) {
      throw new Error(
        `Quota disque staging dépassé (max ${Math.round(STAGE_MAX_TOTAL_BYTES / (1024 * 1024))} Mo). Réimportez un fichier plus court.`,
      );
    }
    await sql(
      `insert into audio_stage_uploads (sub, upload_id, chunk_total, filename, mime)
       values ($1, $2, $3, $4, $5)`,
      [
        sub,
        uploadId,
        chunkTotal,
        opts.filename?.trim() || null,
        opts.mime?.trim() || null,
      ],
    );
    meta = {
      sub,
      total: chunkTotal,
      createdAt: Date.now(),
      bytesSoFar: 0,
      name: opts.filename?.trim() || undefined,
      mime: opts.mime?.trim() || undefined,
    };
  } else {
    if (meta.total !== chunkTotal) {
      throw new Error("Nombre de morceaux MP3 incohérent — réimportez.");
    }
    const age = Date.now() - meta.createdAt;
    if (age > STAGE_TTL_MS) {
      await clearStagedAudio(opts.sub, opts.uploadId);
      throw new Error(
        "Upload MP3 expiré. Réimportez le fichier (garder l’écran allumé).",
      );
    }
    if (opts.filename?.trim() || opts.mime?.trim()) {
      await sql(
        `update audio_stage_uploads
         set filename = coalesce($3, filename),
             mime = coalesce($4, mime)
         where sub = $1 and upload_id = $2`,
        [
          sub,
          uploadId,
          opts.filename?.trim() || null,
          opts.mime?.trim() || null,
        ],
      );
    }
  }

  const existing = await sql<{ n: number | string }>(
    `select coalesce(octet_length(bytes), 0)::int as n
     from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index = $3`,
    [sub, uploadId, chunkIndex],
  );
  const replaced = Number(existing[0]?.n ?? 0);
  if (meta.bytesSoFar - replaced + bytes.length > STAGE_MAX_TOTAL_BYTES) {
    throw new Error(
      `Fichier MP3 trop volumineux pour l’envoi fragmenté (max ${Math.round(STAGE_MAX_TOTAL_BYTES / (1024 * 1024))} Mo). Exportez un fichier plus court, ou en WAV mono 16 kHz depuis Plaud.`,
    );
  }

  const payload = Buffer.from(bytes);
  await sql(
    `insert into audio_stage_parts (sub, upload_id, chunk_index, bytes)
     values ($1, $2, $3, $4)
     on conflict (sub, upload_id, chunk_index)
     do update set bytes = excluded.bytes`,
    [sub, uploadId, chunkIndex, payload],
  );

  const partCount = await sql<{ n: number | string }>(
    `select count(*)::int as n from audio_stage_parts
     where sub = $1 and upload_id = $2`,
    [sub, uploadId],
  );
  const staged = Number(partCount[0]?.n ?? 0);
  if (staged > STAGE_MAX_PARTS) {
    await clearStagedAudio(opts.sub, opts.uploadId);
    throw new Error(
      `Trop de morceaux MP3 (max ${STAGE_MAX_PARTS}). Réimportez un fichier plus court.`,
    );
  }

  const bytesSoFar = await uploadBytesSoFar(sub, uploadId);
  return {
    staged,
    total: chunkTotal,
    bytesSoFar,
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
  const meta = await assertStageOwner(sub, uploadId);
  if (!meta) {
    throw new Error(
      "Upload MP3 incomplet ou expiré. Réimportez le fichier (garder l’écran allumé).",
    );
  }
  const safeSub = safeSubDir(sub);
  const id = assertUploadId(uploadId);

  if (meta.bytesSoFar > STAGE_MAX_TOTAL_BYTES || meta.total > STAGE_MAX_PARTS) {
    await clearStagedAudio(sub, uploadId);
    throw new Error(
      `Fichier MP3 hors limites (max ${Math.round(STAGE_MAX_TOTAL_BYTES / (1024 * 1024))} Mo, ${STAGE_MAX_PARTS} parties).`,
    );
  }

  const rows = await sql<{ chunk_index: number; bytes: unknown }>(
    `select chunk_index, bytes from audio_stage_parts
     where sub = $1 and upload_id = $2
     order by chunk_index asc`,
    [safeSub, id],
  );
  const byIndex = new Map<number, Uint8Array>();
  for (const row of rows) {
    byIndex.set(Number(row.chunk_index), asBytes(row.bytes));
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (let i = 0; i < meta.total; i++) {
    const part = byIndex.get(i);
    if (!part) {
      throw new Error(
        `Morceau MP3 manquant (${i + 1}/${meta.total}). Réimportez le fichier.`,
      );
    }
    totalBytes += part.length;
    if (totalBytes > STAGE_MAX_TOTAL_BYTES) {
      await clearStagedAudio(sub, uploadId);
      throw new Error(
        `Fichier MP3 trop volumineux (max ${Math.round(STAGE_MAX_TOTAL_BYTES / (1024 * 1024))} Mo).`,
      );
    }
    chunks.push(part);
  }

  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return {
    bytes: out,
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
    const safeSub = safeSubDir(sub);
    const id = assertUploadId(uploadId);
    await deleteUpload(safeSub, id);
  } catch {
    /* ignore */
  }
}

export type PreparedWavJob = {
  uploadId: string;
  partCount: number;
  partStartsSec: number[];
  overlapSec: number;
  normalized: boolean;
};

/**
 * Replace compressed staging with PCM WAV parts for short per-part OpenAI POSTs.
 * Avoids one mega phase=run that the host kills with HTML 502.
 */
export async function storeWavPartsForDiarize(opts: {
  sub: string;
  uploadId: string;
  parts: File[];
  partStartsSec: number[];
  overlapSec: number;
  filename?: string;
  normalized: boolean;
}): Promise<PreparedWavJob> {
  const sub = safeSubDir(opts.sub);
  const uploadId = assertUploadId(opts.uploadId);
  if (!opts.parts.length) {
    throw new Error("Aucune partie WAV après conversion ffmpeg.");
  }
  if (opts.parts.length > STAGE_MAX_PARTS) {
    throw new Error(
      `Trop de parties WAV après découpe (max ${STAGE_MAX_PARTS}).`,
    );
  }
  await deleteUpload(sub, uploadId);
  const metaJson = JSON.stringify({
    partStartsSec: opts.partStartsSec,
    overlapSec: opts.overlapSec,
    normalized: opts.normalized,
  });
  await sql(
    `insert into audio_stage_uploads
       (sub, upload_id, chunk_total, filename, mime, kind, meta_json)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      sub,
      uploadId,
      opts.parts.length,
      opts.filename || "audio.wav",
      "audio/wav",
      "wav",
      metaJson,
    ],
  );
  for (let i = 0; i < opts.parts.length; i++) {
    const part = opts.parts[i]!;
    const bytes = new Uint8Array(await part.arrayBuffer());
    if (bytes.length > STAGE_MAX_TOTAL_BYTES) {
      await deleteUpload(sub, uploadId);
      throw new Error("Partie WAV hors limites après conversion.");
    }
    await sql(
      `insert into audio_stage_parts (sub, upload_id, chunk_index, bytes)
       values ($1, $2, $3, $4)`,
      [sub, uploadId, i, Buffer.from(bytes)],
    );
  }
  return {
    uploadId,
    partCount: opts.parts.length,
    partStartsSec: opts.partStartsSec,
    overlapSec: opts.overlapSec,
    normalized: opts.normalized,
  };
}

export async function readPreparedWavMeta(
  sub: string,
  uploadId: string,
): Promise<{
  partCount: number;
  partStartsSec: number[];
  overlapSec: number;
  normalized: boolean;
}> {
  const meta = await assertStageOwner(sub, uploadId);
  if (!meta || meta.kind !== "wav") {
    throw new Error(
      "Préparation audio expirée ou incomplete. Réimportez le fichier Plaud.",
    );
  }
  let partStartsSec: number[] = [];
  let overlapSec = 0;
  let normalized = false;
  try {
    const parsed = JSON.parse(meta.metaJson || "{}") as {
      partStartsSec?: number[];
      overlapSec?: number;
      normalized?: boolean;
    };
    partStartsSec = Array.isArray(parsed.partStartsSec)
      ? parsed.partStartsSec.map(Number)
      : [];
    overlapSec = Number(parsed.overlapSec) || 0;
    normalized = Boolean(parsed.normalized);
  } catch {
    /* keep defaults */
  }
  return {
    partCount: meta.total,
    partStartsSec,
    overlapSec,
    normalized,
  };
}

export async function readWavPartFile(
  sub: string,
  uploadId: string,
  index: number,
): Promise<File> {
  const meta = await readPreparedWavMeta(sub, uploadId);
  if (!Number.isInteger(index) || index < 0 || index >= meta.partCount) {
    throw new Error(`Index de partie WAV invalide (${index + 1}).`);
  }
  const safeSub = safeSubDir(sub);
  const id = assertUploadId(uploadId);
  const rows = await sql<{ bytes: unknown }>(
    `select bytes from audio_stage_parts
     where sub = $1 and upload_id = $2 and chunk_index = $3`,
    [safeSub, id, index],
  );
  const row = rows[0];
  if (!row) {
    throw new Error(
      `Partie WAV manquante (${index + 1}/${meta.partCount}). Réimportez.`,
    );
  }
  const bytes = asBytes(row.bytes);
  return new File([bytes], `part-${String(index + 1).padStart(3, "0")}.wav`, {
    type: "audio/wav",
  });
}

/**
 * ffmpeg → PCM WAV 16 kHz mono when needed, then split for OpenAI (not gateway).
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
 * Full server pipeline for one compressed buffer (single-request path).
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
      "OpenAI n’a détecté aucune parole (fichier trop court, silence, ou séance trop bruitée). Réessayez avec un enregistrement plus long, ou exportez en WAV depuis Plaud.",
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
