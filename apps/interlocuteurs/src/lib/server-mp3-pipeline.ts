/**
 * Server path for every import:
 * staged slices → ffmpeg PCM 16 kHz mono → short parts stored in SQL → one OpenAI call per part.
 *
 * All state lives in shared SQL (Postgres when published, PGlite locally),
 * because consecutive requests may land on different server instances.
 */

import {
  CHUNK_OVERLAP_SECONDS,
  GATEWAY_MAX_BYTES,
  MAX_PREPARED_PARTS,
  OPENAI_WAV_PART_BYTES,
  PCM_BYTES_PER_SEC,
  PCM_RATE,
  SEGMENT_SECONDS,
  STAGE_SLICE_LIMIT,
  STAGE_TOTAL_BYTES,
} from "./audio-limits";
import { sql } from "./db";
import { DiarizeError } from "./diarize-error";
import { decodeToPcm16k, needsOpenAiNormalize } from "./ffmpeg-normalize";
import type { SpeakerReference } from "./openai";
import { wrapPcm16k } from "./wav-split";

/** Hard caps for staged audio, per viewer. */
export const STAGE_MAX_TOTAL_BYTES = STAGE_TOTAL_BYTES; // 80 Mo
export const STAGE_MAX_PARTS = STAGE_SLICE_LIMIT;
export const STAGE_MAX_PART_BYTES = GATEWAY_MAX_BYTES; // 512 KiB
/** Idle time after which an import is dropped; every request refreshes it. */
export const STAGE_TTL_MS = 20 * 60 * 1000;
export const STAGE_MAX_UPLOADS_PER_VIEWER = 2;

/** Prepared PCM parts share the parts table above the upload slice range. */
const PREPARED_BASE = 100_000;
const MAX_SPEAKER_REFS = 4;

type StageMeta = {
  total: number;
  sub: string;
  name?: string;
  mime?: string;
  kind?: string;
  metaJson?: string;
};

function safeSubDir(sub: string): string {
  const cleaned = sub.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  if (!cleaned) throw new DiarizeError("Identité viewer invalide pour le staging.", 403);
  return cleaned;
}

function assertUploadId(uploadId: string): string {
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(uploadId)) {
    throw new DiarizeError("Identifiant d’upload invalide.", 400);
  }
  return uploadId;
}

function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === "string" && value.startsWith("\\x")) {
    return Buffer.from(value.slice(2), "hex");
  }
  throw new DiarizeError("Données audio staging illisibles.", 500);
}

function buf(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

async function loadUpload(sub: string, uploadId: string): Promise<StageMeta | null> {
  const rows = await sql<{
    sub: string;
    chunk_total: number;
    filename: string | null;
    mime: string | null;
    kind: string | null;
    meta_json: string | null;
  }>(
    `update audio_stage_uploads set created_at = now()
     where sub = $1 and upload_id = $2
     returning sub, chunk_total, filename, mime, kind, meta_json`,
    [sub, uploadId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    sub: row.sub,
    total: Number(row.chunk_total),
    name: row.filename || undefined,
    mime: row.mime || undefined,
    kind: row.kind || undefined,
    metaJson: row.meta_json || undefined,
  };
}

async function deleteUpload(sub: string, uploadId: string): Promise<void> {
  await sql(
    `with p as (delete from audio_stage_parts where sub = $1 and upload_id = $2),
          r as (delete from audio_stage_results where sub = $1 and upload_id = $2),
          s as (delete from audio_stage_speakers where sub = $1 and upload_id = $2)
     delete from audio_stage_uploads where sub = $1 and upload_id = $2`,
    [sub, uploadId],
  );
}

/** Cleanup of idle imports. */
export async function sweepStaleStages(): Promise<void> {
  const cutoff = new Date(Date.now() - STAGE_TTL_MS).toISOString();
  const stale = await sql<{ sub: string; upload_id: string }>(
    `select sub, upload_id from audio_stage_uploads where created_at < $1::timestamptz limit 50`,
    [cutoff],
  );
  for (const r of stale) await deleteUpload(r.sub, r.upload_id);
}

export async function assertStageOwner(sub: string, uploadId: string): Promise<StageMeta | null> {
  const safeSub = safeSubDir(sub);
  const id = assertUploadId(uploadId);
  const meta = await loadUpload(safeSub, id);
  if (!meta) return null;
  if (meta.sub !== safeSub) {
    throw new DiarizeError("Ce dépôt audio appartient à une autre session. Réimportez le fichier.", 403);
  }
  return meta;
}

async function evictOldestUploads(sub: string): Promise<void> {
  const open = await sql<{ upload_id: string }>(
    `select upload_id from audio_stage_uploads where sub = $1 order by created_at desc`,
    [sub],
  );
  for (const r of open.slice(STAGE_MAX_UPLOADS_PER_VIEWER - 1)) {
    await deleteUpload(sub, r.upload_id);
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
    throw new DiarizeError(`Index de morceau audio invalide (max ${STAGE_MAX_PARTS} parties).`, 400);
  }
  if (!bytes.length) throw new DiarizeError("Morceau audio vide.", 400);
  if (bytes.length > STAGE_MAX_PART_BYTES) {
    throw new DiarizeError(
      `Morceau trop volumineux (max ${Math.round(STAGE_MAX_PART_BYTES / 1024)} Ko).`,
      413,
    );
  }

  let meta = await loadUpload(sub, uploadId);
  if (!meta) {
    await sweepStaleStages();
    await evictOldestUploads(sub);
    await sql(
      `insert into audio_stage_uploads (sub, upload_id, chunk_total, filename, mime, kind)
       values ($1, $2, $3, $4, $5, 'upload')
       on conflict (sub, upload_id) do nothing`,
      [sub, uploadId, chunkTotal, opts.filename?.trim().slice(0, 200) || null, opts.mime?.trim().slice(0, 100) || null],
    );
    meta = await loadUpload(sub, uploadId);
    if (!meta) throw new DiarizeError("Staging audio indisponible.", 503, true);
  }
  if (meta.kind === "wav") {
    // A late retry after prepare: the upload is already complete.
    return { staged: chunkTotal, total: chunkTotal, bytesSoFar: 0 };
  }
  if (meta.total !== chunkTotal) {
    throw new DiarizeError("Nombre de morceaux audio incohérent — réimportez.", 400);
  }

  const stats = await sql<{ n: number | string; total: number | string }>(
    `select count(*)::int as n, coalesce(sum(octet_length(bytes)), 0)::bigint as total
     from audio_stage_parts
     where sub = $1 and upload_id = $2 and chunk_index < $3 and chunk_index <> $4`,
    [sub, uploadId, PREPARED_BASE, chunkIndex],
  );
  const bytesSoFar = Number(stats[0]?.total ?? 0) + bytes.length;
  if (bytesSoFar > STAGE_MAX_TOTAL_BYTES) {
    await deleteUpload(sub, uploadId);
    throw new DiarizeError(
      `Quota disque staging dépassé : fichier trop volumineux (max ${Math.round(STAGE_MAX_TOTAL_BYTES / (1024 * 1024))} Mo).`,
      422,
    );
  }

  await sql(
    `insert into audio_stage_parts (sub, upload_id, chunk_index, bytes)
     values ($1, $2, $3, $4)
     on conflict (sub, upload_id, chunk_index) do update set bytes = excluded.bytes`,
    [sub, uploadId, chunkIndex, buf(bytes)],
  );
  return { staged: Number(stats[0]?.n ?? 0) + 1, total: chunkTotal, bytesSoFar };
}

export async function readStagedAudio(
  sub: string,
  uploadId: string,
): Promise<{ bytes: Uint8Array; chunkTotal: number; filename?: string; mime?: string }> {
  const meta = await assertStageOwner(sub, uploadId);
  if (!meta || meta.kind === "wav") {
    throw new DiarizeError(
      "Upload audio incomplet ou expiré. Réimportez le fichier (garder l’écran allumé).",
      410,
      false,
      "expired",
    );
  }
  const safeSub = safeSubDir(sub);
  const id = assertUploadId(uploadId);
  const rows = await sql<{ chunk_index: number; bytes: unknown }>(
    `select chunk_index, bytes from audio_stage_parts
     where sub = $1 and upload_id = $2 and chunk_index < $3
     order by chunk_index asc`,
    [safeSub, id, PREPARED_BASE],
  );
  const byIndex = new Map<number, Uint8Array>();
  for (const row of rows) byIndex.set(Number(row.chunk_index), asBytes(row.bytes));

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (let i = 0; i < meta.total; i++) {
    const part = byIndex.get(i);
    if (!part) {
      throw new DiarizeError(
        `Morceau audio manquant (${i + 1}/${meta.total}).`,
        409,
        false,
        `missing:${i}`,
      );
    }
    totalBytes += part.length;
    chunks.push(part);
  }
  if (totalBytes > STAGE_MAX_TOTAL_BYTES || meta.total > STAGE_MAX_PARTS) {
    await deleteUpload(safeSub, id);
    throw new DiarizeError("Fichier audio hors limites (max 80 Mo).", 422);
  }
  return {
    bytes: Buffer.concat(chunks, totalBytes),
    chunkTotal: meta.total,
    filename: meta.name,
    mime: meta.mime,
  };
}

export async function clearStagedAudio(sub: string, uploadId: string): Promise<void> {
  try {
    await deleteUpload(safeSubDir(sub), assertUploadId(uploadId));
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
  durationSec: number;
};

function parseJob(uploadId: string, meta: StageMeta): PreparedWavJob {
  const parsed = JSON.parse(meta.metaJson || "{}") as Partial<PreparedWavJob>;
  return {
    uploadId,
    partCount: meta.total,
    partStartsSec: Array.isArray(parsed.partStartsSec) ? parsed.partStartsSec.map(Number) : [],
    overlapSec: Number(parsed.overlapSec) || 0,
    normalized: Boolean(parsed.normalized),
    durationSec: Number(parsed.durationSec) || 0,
  };
}

/** Existing prepared job, if this upload was already prepared. */
export async function findPreparedJob(sub: string, uploadId: string): Promise<PreparedWavJob | null> {
  const meta = await assertStageOwner(sub, uploadId);
  return meta?.kind === "wav" ? parseJob(uploadId, meta) : null;
}

export async function readPreparedWavMeta(sub: string, uploadId: string): Promise<PreparedWavJob> {
  const job = await findPreparedJob(sub, uploadId);
  if (!job) {
    throw new DiarizeError("Préparation audio expirée. Réimportez le fichier.", 410, false, "expired");
  }
  return job;
}

/**
 * Decode the upload and store short overlapping PCM parts.
 * Idempotent: the source slices stay until every part is written.
 */
export async function storeWavPartsForDiarize(opts: {
  sub: string;
  uploadId: string;
  bytes: Uint8Array;
  filename: string;
  mime: string;
}): Promise<PreparedWavJob> {
  const sub = safeSubDir(opts.sub);
  const uploadId = assertUploadId(opts.uploadId);
  const partBytes = OPENAI_WAV_PART_BYTES - 44;
  const overlapBytes = CHUNK_OVERLAP_SECONDS * PCM_BYTES_PER_SEC;
  const step = partBytes - overlapBytes;
  const tailFold = 4 * PCM_BYTES_PER_SEC;

  const starts: number[] = [];
  let pending: Buffer = Buffer.alloc(0);
  let consumed = 0;
  let batch: Buffer[] = [];

  const flush = async () => {
    if (!batch.length) return;
    const first = starts.length - batch.length;
    const values: unknown[] = [sub, uploadId];
    const tuples = batch.map((b, i) => {
      values.push(PREPARED_BASE + first + i, b);
      return `($1, $2, $${values.length - 1}, $${values.length})`;
    });
    batch = [];
    await sql(
      `insert into audio_stage_parts (sub, upload_id, chunk_index, bytes) values ${tuples.join(", ")}
       on conflict (sub, upload_id, chunk_index) do update set bytes = excluded.bytes`,
      values,
    );
  };
  const emit = async (pcm: Buffer) => {
    if (starts.length >= MAX_PREPARED_PARTS) {
      throw new DiarizeError("Enregistrement trop long.", 422);
    }
    starts.push(consumed / PCM_BYTES_PER_SEC);
    batch.push(Buffer.from(pcm));
    if (batch.length >= 6) await flush();
  };

  const total = await decodeToPcm16k(opts.bytes, opts.filename, async (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : buf(chunk);
    while (pending.length >= partBytes + tailFold) {
      await emit(pending.subarray(0, partBytes));
      pending = pending.subarray(step);
      consumed += step;
    }
  });
  const rest = pending.subarray(0, pending.length - (pending.length % 2));
  if (rest.length > partBytes + tailFold / 2) {
    await emit(rest.subarray(0, partBytes));
    consumed += step;
    await emit(rest.subarray(step));
  } else if (rest.length) {
    await emit(rest);
  }
  await flush();
  if (!starts.length) throw new DiarizeError("Aucune partie audio après conversion.", 422);

  const job: PreparedWavJob = {
    uploadId,
    partCount: starts.length,
    partStartsSec: starts,
    overlapSec: starts.length > 1 ? CHUNK_OVERLAP_SECONDS : 0,
    normalized: needsOpenAiNormalize(opts.bytes, opts.filename, opts.mime),
    durationSec: total / PCM_BYTES_PER_SEC,
  };
  await sql(
    `insert into audio_stage_uploads (sub, upload_id, chunk_total, filename, mime, kind, meta_json)
     values ($1, $2, $3, $4, 'audio/wav', 'wav', $5)
     on conflict (sub, upload_id) do update
       set chunk_total = excluded.chunk_total, kind = 'wav', meta_json = excluded.meta_json, created_at = now()`,
    [sub, uploadId, job.partCount, opts.filename.slice(0, 200), JSON.stringify(job)],
  );
  await sql(
    `delete from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index < $3`,
    [sub, uploadId, PREPARED_BASE],
  );
  return job;
}

export async function readPartPcm(sub: string, uploadId: string, index: number): Promise<Uint8Array> {
  const rows = await sql<{ bytes: unknown }>(
    `select bytes from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index = $3`,
    [safeSubDir(sub), assertUploadId(uploadId), PREPARED_BASE + index],
  );
  if (!rows[0]) {
    throw new DiarizeError(`Partie audio manquante (${index + 1}). Réimportez.`, 410, false, "expired");
  }
  return asBytes(rows[0].bytes);
}

export function pcmToFile(pcm: Uint8Array, name = "audio.wav"): File {
  return new File([wrapPcm16k(pcm) as BlobPart], name, { type: "audio/wav" });
}

/** Sub-range of a part when the client asks for smaller pieces. */
export function subRange(pcmLength: number, subIndex: number, subTotal: number) {
  if (subTotal <= 1) return { start: 0, end: pcmLength, overlapSec: 0 };
  const overlap = Math.min(CHUNK_OVERLAP_SECONDS, SEGMENT_SECONDS / subTotal / 4);
  const overlapBytes = Math.floor(overlap * PCM_RATE) * 2;
  const step = Math.floor(pcmLength / subTotal / 2) * 2;
  const start = subIndex * step;
  const end = subIndex === subTotal - 1 ? pcmLength : Math.min(pcmLength, start + step + overlapBytes);
  return { start, end, overlapSec: overlapBytes / PCM_BYTES_PER_SEC };
}

export async function readCachedResult<T>(sub: string, uploadId: string, key: string): Promise<T | null> {
  const rows = await sql<{ payload: string }>(
    `select payload from audio_stage_results where sub = $1 and upload_id = $2 and result_key = $3`,
    [safeSubDir(sub), assertUploadId(uploadId), key],
  );
  return rows[0] ? (JSON.parse(rows[0].payload) as T) : null;
}

export async function cacheResult(sub: string, uploadId: string, key: string, value: unknown) {
  await sql(
    `insert into audio_stage_results (sub, upload_id, result_key, payload) values ($1, $2, $3, $4)
     on conflict (sub, upload_id, result_key) do update set payload = excluded.payload`,
    [safeSubDir(sub), assertUploadId(uploadId), key, JSON.stringify(value)],
  );
}

export async function readSpeakerRefs(sub: string, uploadId: string): Promise<SpeakerReference[]> {
  const rows = await sql<{ name: string; pcm: unknown }>(
    `select name, pcm from audio_stage_speakers where sub = $1 and upload_id = $2 order by name limit $3`,
    [safeSubDir(sub), assertUploadId(uploadId), MAX_SPEAKER_REFS],
  );
  return rows.map((r) => ({ name: r.name, pcm: asBytes(r.pcm) }));
}

/** Store a voice sample for a new speaker; returns its stable name or null when full. */
export async function addSpeakerRef(
  sub: string,
  uploadId: string,
  pcm: Uint8Array,
): Promise<string | null> {
  for (let i = 1; i <= MAX_SPEAKER_REFS; i++) {
    const name = `S${i}`;
    const rows = await sql<{ name: string }>(
      `insert into audio_stage_speakers (sub, upload_id, name, pcm) values ($1, $2, $3, $4)
       on conflict (sub, upload_id, name) do nothing returning name`,
      [safeSubDir(sub), assertUploadId(uploadId), name, buf(pcm)],
    );
    if (rows[0]) return name;
  }
  return null;
}
