/**
 * Server path for every import:
 * staged slices → bounded preparation steps → one 45 s PCM window per OpenAI call.
 *
 * Audio already in 16 kHz mono WAV is read straight from the uploaded slices.
 * Other formats are transcoded a few minutes per request into ADPCM rows.
 * All state lives in shared SQL (Postgres when published, PGlite locally),
 * because consecutive requests may land on different server instances.
 */

import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADPCM_BLOCK,
  ADPCM_BLOCK_SAMPLES,
  ADPCM_HEADER_BYTES,
  AdpcmEncoder,
  decodeAdpcm,
  readAdpcmHeader,
} from "./adpcm";
import {
  CHUNK_OVERLAP_SECONDS,
  GATEWAY_MAX_BYTES,
  MAX_AUDIO_SECONDS,
  MAX_AUDIO_TOLERANCE_SECONDS,
  MAX_PREPARED_PARTS,
  PCM_BYTES_PER_SEC,
  PCM_RATE,
  PREPARE_BUDGET_MS,
  PREPARE_MAX_STEPS,
  PREPARE_STEP_SECONDS,
  SEGMENT_SECONDS,
  SESSION_AUDIO_SECONDS,
  sizeCap,
  STAGE_SLICE_LIMIT,
  STAGE_TOTAL_BYTES,
  STREAM_AHEAD_BYTES,
  STREAM_HELD_BYTES,
  STREAM_MAX_BYTES,
  STREAM_SLICE_LIMIT,
} from "./audio-limits";
import { sql } from "./db";
import { DiarizeError, isDatabaseFull, isStorageFull } from "./diarize-error";
import {
  decodeFileWindow,
  decodeFrames,
  decodeToPcm16k,
  hasFfmpeg,
  inputExtension,
  isTargetPcmWav16kMono,
  tooLong,
  type PcmSink,
} from "./ffmpeg-normalize";
import { extendPartialIndex, frameAt, openFrameIndex, seekPoint, trimFrameIndex, type FrameIndex } from "./frame-index";
import type { SpeakerReference } from "./openai";
import { quietestCut } from "./silence";
import { claimStaging, ensureStaging, freeOnDatabaseFull, freeSessions, sessionOverhead, stagingFreed } from "./stage-budget";
import { dropStagedSource, readsInPlace, withStagedSource } from "./staged-source";
import { canReduceWav, parseWavInfo, Pcm16kReducer, wrapPcm16k } from "./wav-split";

/** Hard caps for staged audio, per import. All imports together share STAGING_BUDGET_BYTES. */
export const STAGE_MAX_TOTAL_BYTES = STAGE_TOTAL_BYTES; // 256 Mo
export const STAGE_MAX_PARTS = STAGE_SLICE_LIMIT;
export const STAGE_MAX_PART_BYTES = GATEWAY_MAX_BYTES; // 512 KiB
/** Idle time after which a cutting session is dropped; every request refreshes it. */
export const STAGE_TTL_MS = 60 * 60 * 1000;
/** Idle time after which an import is dropped. Until then it can be resumed, unless its space is needed. */
export const IMPORT_TTL_MS = 12 * 60 * 60 * 1000;

/** Prepared ADPCM rows share the parts table above the upload slice range. */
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

/** Postgres text refuses NUL characters. */
function text(value: string | undefined, max: number): string | null {
  return value?.replace(/\u0000/g, "").trim().slice(0, max) || null;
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
  stagingFreed();
}

/** Run a step that writes temporary audio; when storage is full, free this import and fail. */
async function guarded<T>(sub: string, uploadId: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (isStorageFull(err)) await freeAfterFull(sub, uploadId, err);
    throw err;
  }
}

export async function freeAfterFull(sub: string, uploadId: string, err: unknown): Promise<void> {
  if (!isStorageFull(err)) return;
  let safeSub: string;
  let id: string;
  try {
    safeSub = safeSubDir(sub);
    id = assertUploadId(uploadId);
  } catch {
    return;
  }
  await dropLocalSource(`${safeSub}/${id}`);
  if (isDatabaseFull(err)) await freeOnDatabaseFull(safeSub, id);
  else await deleteUpload(safeSub, id).catch(() => undefined);
}

/** Cleanup of idle imports. */
export async function sweepStaleStages(): Promise<void> {
  const cutoff = new Date(Date.now() - STAGE_TTL_MS).toISOString();
  const importCutoff = new Date(Date.now() - IMPORT_TTL_MS).toISOString();
  const stale = await sql<{ sub: string; upload_id: string }>(
    `select sub, upload_id from audio_stage_uploads
     where created_at < $2::timestamptz or (sub like 'cut:%' and created_at < $1::timestamptz) limit 500`,
    [cutoff, importCutoff],
  );
  if (stale.length) await freeSessions(stale);
  // A write that raced with the end of its import.
  for (const t of ["audio_stage_results", "audio_stage_speakers"]) {
    await sql(`delete from ${t} t where not exists (select 1 from audio_stage_uploads u where u.sub = t.sub and u.upload_id = t.upload_id)`);
  }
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

type StageChunk = {
  sub: string;
  uploadId: string;
  chunkIndex: number;
  chunkTotal: number;
  bytes: Uint8Array;
  filename?: string;
  mime?: string;
  /** Size of a file sent a stretch at a time, in slices of `sliceBytes`. */
  stream?: { size: number; slice: number };
};

export function stageAudioChunk(opts: StageChunk): Promise<{ staged: number; total: number; bytesSoFar: number }> {
  return guarded(opts.sub, opts.uploadId, () => storeChunk(opts));
}

async function storeChunk(opts: StageChunk): Promise<{ staged: number; total: number; bytesSoFar: number }> {
  const sub = safeSubDir(opts.sub);
  const uploadId = assertUploadId(opts.uploadId);
  const { chunkIndex, chunkTotal, bytes } = opts;

  if (
    !Number.isInteger(chunkIndex) ||
    !Number.isInteger(chunkTotal) ||
    chunkTotal < 1 ||
    chunkTotal > (opts.stream ? STREAM_SLICE_LIMIT : STAGE_MAX_PARTS) ||
    chunkIndex < 0 ||
    chunkIndex >= chunkTotal
  ) {
    throw new DiarizeError(`Index de morceau audio invalide (max ${opts.stream ? STREAM_SLICE_LIMIT : STAGE_MAX_PARTS} parties).`, 400);
  }
  if (!bytes.length) throw new DiarizeError("Morceau audio vide.", 400);
  if (bytes.length > STAGE_MAX_PART_BYTES) {
    throw new DiarizeError(
      `Morceau trop volumineux (max ${Math.round(STAGE_MAX_PART_BYTES / 1024)} Ko).`,
      413,
    );
  }

  const asked = opts.stream;
  if (asked) {
    if (asked.size > STREAM_MAX_BYTES) throw new DiarizeError(`Fichier trop volumineux (max ${sizeCap(STREAM_MAX_BYTES)}).`, 422);
    if (!(asked.size > 0 && asked.slice >= MIN_STREAM_SLICE && asked.slice <= STAGE_MAX_PART_BYTES) || Math.ceil(asked.size / asked.slice) !== chunkTotal) {
      throw new DiarizeError("Découpage du fichier audio incohérent — réimportez.", 400);
    }
  }

  let meta = await loadUpload(sub, uploadId);
  if (!meta) {
    await sweepStaleStages();
    // No fixed number of open imports: refuse a file that cannot fit before it is sent.
    const whole = chunkIndex < chunkTotal - 1 ? Math.min(STAGE_MAX_TOTAL_BYTES, chunkTotal * bytes.length) : bytes.length;
    await ensureStaging(sub, uploadId, (asked ? Math.min(STREAM_AHEAD_BYTES, asked.size) : whole) + sessionOverhead());
    if (sessionOverhead()) await claimStaging(sub, uploadId, sessionOverhead());
    await sql(
      `insert into audio_stage_uploads (sub, upload_id, chunk_total, filename, mime, kind, meta_json)
       values ($1, $2, $3, $4, $5, 'upload', $6)
       on conflict (sub, upload_id) do nothing`,
      [sub, uploadId, chunkTotal, text(opts.filename, 200), text(opts.mime, 100), asked ? JSON.stringify({ stream: { size: asked.size, slice: asked.slice, from: 0 } }) : null],
    );
    meta = await loadUpload(sub, uploadId);
    if (!meta) throw new DiarizeError("Staging audio indisponible.", 503, true);
  }
  const stream = meta.kind === "upload" || meta.kind === "preparing" ? streamOf(meta) : null;
  if (stream) {
    if (meta.total !== chunkTotal) throw new DiarizeError("Nombre de morceaux audio incohérent — réimportez.", 400);
    if (bytes.length !== Math.min(stream.slice, stream.size - chunkIndex * stream.slice)) {
      throw new DiarizeError("Morceau audio de taille inattendue — réimportez.", 400);
    }
    // A late retry of a slice already converted.
    if (chunkIndex < stream.from) return { staged: chunkIndex + 1, total: chunkTotal, bytesSoFar: 0 };
    if ((chunkIndex - stream.from) * stream.slice >= STREAM_HELD_BYTES) {
      throw new DiarizeError("Envoi trop en avance sur la conversion audio. Réimportez le fichier.", 409);
    }
    await claimStaging(sub, uploadId, bytes.length);
    await sql(
      `insert into audio_stage_parts (sub, upload_id, chunk_index, bytes)
       values ($1, $2, $3, $4)
       on conflict (sub, upload_id, chunk_index) do update set bytes = excluded.bytes`,
      [sub, uploadId, chunkIndex, buf(bytes)],
    );
    return { staged: chunkIndex + 1, total: chunkTotal, bytesSoFar: 0 };
  }
  if (meta.kind === "wav" || meta.kind === "preparing") {
    // A late retry after prepare started: the upload is already complete.
    return { staged: chunkTotal, total: chunkTotal, bytesSoFar: 0 };
  }
  if (meta.total !== chunkTotal) {
    throw new DiarizeError("Nombre de morceaux audio incohérent — réimportez.", 400);
  }
  if (chunkTotal > STAGE_MAX_PARTS) throw new DiarizeError(`Index de morceau audio invalide (max ${STAGE_MAX_PARTS} parties).`, 400);

  // With few enough slices even the largest ones stay under the cap.
  const stats =
    chunkTotal * STAGE_MAX_PART_BYTES <= STAGE_MAX_TOTAL_BYTES
      ? []
      : await sql<{ total: number | string }>(
          `select coalesce(sum(octet_length(bytes)), 0)::bigint as total
           from audio_stage_parts
           where sub = $1 and upload_id = $2 and chunk_index < $3 and chunk_index <> $4`,
          [sub, uploadId, PREPARED_BASE, chunkIndex],
        );
  const bytesSoFar = Number(stats[0]?.total ?? 0) + bytes.length;
  if (bytesSoFar > STAGE_MAX_TOTAL_BYTES) {
    await deleteUpload(sub, uploadId);
    throw new DiarizeError(
      `Quota disque staging dépassé : fichier trop volumineux (max ${sizeCap(STAGE_MAX_TOTAL_BYTES)}).`,
      422,
    );
  }

  await claimStaging(sub, uploadId, bytes.length);
  await sql(
    `insert into audio_stage_parts (sub, upload_id, chunk_index, bytes)
     values ($1, $2, $3, $4)
     on conflict (sub, upload_id, chunk_index) do update set bytes = excluded.bytes`,
    [sub, uploadId, chunkIndex, buf(bytes)],
  );
  return { staged: chunkIndex + 1, total: chunkTotal, bytesSoFar };
}

function expired(message = "Upload audio incomplet ou expiré. Réimportez le fichier (garder l’écran allumé).") {
  return new DiarizeError(message, 410, false, "expired");
}

type Source = { sub: string; id: string; offsets: number[]; size: number };

/** Byte offsets of every uploaded slice; reports the first missing one. */
async function openSource(sub: string, uploadId: string, meta: StageMeta): Promise<Source> {
  const rows = await sql<{ chunk_index: number; len: number | string }>(
    `select chunk_index, octet_length(bytes) as len from audio_stage_parts
     where sub = $1 and upload_id = $2 and chunk_index < $3
     order by chunk_index asc`,
    [sub, uploadId, PREPARED_BASE],
  );
  const offsets: number[] = [];
  let size = 0;
  for (let i = 0; i < meta.total; i++) {
    const row = rows[i];
    if (!row || Number(row.chunk_index) !== i) {
      throw new DiarizeError(`Morceau audio manquant (${i + 1}/${meta.total}).`, 409, false, `missing:${i}`);
    }
    offsets.push(size);
    size += Number(row.len);
  }
  if (size > STAGE_MAX_TOTAL_BYTES || meta.total > STAGE_MAX_PARTS) {
    throw new DiarizeError(`Fichier audio hors limites (max ${sizeCap(STAGE_MAX_TOTAL_BYTES)}).`, 422);
  }
  return { sub, id: uploadId, offsets, size };
}

async function readSlices(sub: string, id: string, first: number, last: number): Promise<Buffer[]> {
  const rows = await sql<{ chunk_index: number; bytes: unknown }>(
    `select chunk_index, bytes from audio_stage_parts
     where sub = $1 and upload_id = $2 and chunk_index between $3 and $4
     order by chunk_index asc`,
    [sub, id, first, last],
  );
  if (rows.length !== last - first + 1) throw expired();
  return rows.map((r) => buf(asBytes(r.bytes)));
}

function sliceIndex(offsets: number[], byte: number): number {
  let lo = 0;
  let hi = Math.max(0, offsets.length - 1);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid]! <= byte) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Read [start, end) of the uploaded file, loading only the slices it covers. */
async function readSourceRange(src: Source, start: number, end: number): Promise<Buffer> {
  const stop = Math.min(end, src.size);
  if (stop <= start) return Buffer.alloc(0);
  const first = sliceIndex(src.offsets, start);
  let last = first;
  while (last + 1 < src.offsets.length && src.offsets[last + 1]! < stop) last++;
  const joined = Buffer.concat(await readSlices(src.sub, src.id, first, last));
  const base = src.offsets[first]!;
  return joined.subarray(start - base, stop - base);
}

/** Whole uploaded file. Only for small inputs; preparation streams instead. */
export async function readStagedAudio(sub: string, uploadId: string): Promise<{ bytes: Uint8Array }> {
  const meta = await assertStageOwner(sub, uploadId);
  if (!meta || meta.kind === "wav") throw expired();
  const src = await openSource(safeSubDir(sub), assertUploadId(uploadId), meta);
  return { bytes: await readSourceRange(src, 0, src.size) };
}

export async function clearStagedAudio(sub: string, uploadId: string): Promise<void> {
  try {
    const safeSub = safeSubDir(sub);
    const id = assertUploadId(uploadId);
    await dropLocalSource(`${safeSub}/${id}`);
    await deleteUpload(safeSub, id);
  } catch {
    /* ignore */
  }
}

/* Per-instance copy of a file being transcoded, so consecutive steps skip re-reading SQL. */
type LocalSource = { dir: string; path: string; used: number; busy: number };
const localSources = ((globalThis as { localSources?: Map<string, LocalSource> }).localSources ??= new Map());
const LOCAL_SOURCE_TTL_MS = 2 * 60 * 1000;

async function dropLocalSource(key: string) {
  await dropStagedSource(key);
  const entry = localSources.get(key);
  if (!entry || entry.busy) return;
  localSources.delete(key);
  await fs.rm(entry.dir, { recursive: true, force: true }).catch(() => undefined);
}

async function withLocalSource<T>(src: Source, ext: string, run: (path: string) => Promise<T>): Promise<T> {
  const key = `${src.sub}/${src.id}`;
  for (const [k, e] of localSources) {
    if (k !== key && (Date.now() - e.used > LOCAL_SOURCE_TTL_MS || localSources.size > 2)) await dropLocalSource(k);
  }
  let entry = localSources.get(key);
  if (!entry) {
    const dir = await fs.mkdtemp(join(tmpdir(), "interlocuteurs-norm-"));
    const path = join(dir, `input.${ext}`);
    try {
      const fh = await fs.open(path, "w");
      try {
        const batch = 8;
        for (let i = 0; i < src.offsets.length; i += batch) {
          const slices = await readSlices(src.sub, src.id, i, Math.min(src.offsets.length, i + batch) - 1);
          await fh.writeFile(Buffer.concat(slices));
        }
      } finally {
        await fh.close();
      }
    } catch (err) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    entry = { dir, path, used: Date.now(), busy: 0 };
    if (localSources.has(key)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      entry = localSources.get(key)!;
    } else {
      localSources.set(key, entry);
    }
  }
  entry.busy += 1;
  try {
    return await run(entry.path);
  } finally {
    entry.busy -= 1;
    entry.used = Date.now();
    const used = entry.used;
    setTimeout(() => {
      if (localSources.get(key)?.used === used) void dropLocalSource(key);
    }, LOCAL_SOURCE_TTL_MS).unref();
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

/**
 * `wait`: the file is still being opened on the server; ask for the same step again.
 * `need`: send the slices from this one on, then ask again. `whole`: send all of them.
 */
export type PrepareProgress = { prepared: false; prepareStep: number; preparedSec: number; wait?: boolean; need?: number; whole?: boolean };

/** A file sent a stretch at a time. Slices before `from` are converted and erased. */
type Stream = { size: number; slice: number; from: number; index?: FrameIndex };

const MIN_STREAM_SLICE = 16 * 1024;
/** Lead-in decoded before the wanted moment, and audio read after it. */
const STREAM_LEAD_SEC = 2;
const STREAM_TAIL_SEC = 3;
/** Bytes needed to recognize a stream. */
const STREAM_HEAD_BYTES = 4 * 1024 * 1024;

function streamOf(meta: StageMeta): Stream | null {
  if (!meta.metaJson?.includes('"stream"')) return null;
  try {
    return (JSON.parse(meta.metaJson) as { stream?: Stream }).stream ?? null;
  } catch {
    return null;
  }
}

type Layout = {
  codec: "pcm" | "adpcm";
  /** "source": the uploaded slices themselves; "rows": transcoded ADPCM rows. */
  storage: "source" | "rows";
  dataStart: number;
  offsets?: number[];
  /** Instead of `offsets`, when every slice but the last has this size. */
  slice?: number;
  size?: number;
  samples: number;
  step: number;
  stepRows?: number;
  ext: string;
  normalized: boolean;
  /** Cut points (samples) placed in pauses; absent on layouts planned evenly. */
  cuts?: number[];
  stream?: Stream;
};

/** About 30 s of ADPCM per SQL row. */
const ROW_BLOCKS = 480;
const ROW_BYTES = ROW_BLOCKS * ADPCM_BLOCK;
const ROW_SAMPLES = ROW_BLOCKS * ADPCM_BLOCK_SAMPLES;
const STEP_ROWS = Math.max(1, Math.round((PREPARE_STEP_SECONDS * PCM_RATE) / ROW_SAMPLES));
const MAX_SAMPLES = (MAX_AUDIO_SECONDS + MAX_AUDIO_TOLERANCE_SECONDS) * PCM_RATE;

const PART_SAMPLES = SEGMENT_SECONDS * PCM_RATE;
const OVERLAP_SAMPLES = CHUNK_OVERLAP_SECONDS * PCM_RATE;

/** Fewest parts of at most SEGMENT_SECONDS, spread evenly over the recording. */
export function planParts(samples: number): { start: number; end: number }[] {
  if (samples <= 0) return [];
  if (samples <= PART_SAMPLES) return [{ start: 0, end: samples }];
  const count = Math.ceil((samples - OVERLAP_SAMPLES) / (PART_SAMPLES - OVERLAP_SAMPLES));
  if (count > MAX_PREPARED_PARTS) throw tooLong();
  const step = Math.ceil((samples - OVERLAP_SAMPLES) / count);
  return Array.from({ length: count }, (_, i) => ({
    start: i * step,
    end: i === count - 1 ? samples : Math.min(samples, i * step + step + OVERLAP_SAMPLES),
  }));
}

/** Furthest a cut may move away from its even position. */
const CUT_SEARCH = 8 * PCM_RATE;
const MIN_STEP = 15 * PCM_RATE;
const HALF_OVERLAP = OVERLAP_SAMPLES / 2;

function partsOf(l: Layout): { start: number; end: number }[] {
  if (!l.cuts?.length) return planParts(l.samples);
  const edges = [0, ...l.cuts, l.samples];
  return edges.slice(0, -1).map((a, i) => ({
    start: i === 0 ? 0 : a - HALF_OVERLAP,
    end: i === edges.length - 2 ? l.samples : edges[i + 1]! + HALF_OVERLAP,
  }));
}

/** Move each cut of the even plan into a nearby pause, keeping the same number of parts. */
async function planCuts(sub: string, id: string, l: Layout): Promise<Layout> {
  const even = planParts(l.samples);
  if (even.length < 2) return l;
  // Over many hours this would outlast one request; each call still finds its own pause.
  if (l.samples > (SESSION_AUDIO_SECONDS + MAX_AUDIO_TOLERANCE_SECONDS) * PCM_RATE) return l;
  const count = even.length;
  const maxStep = PART_SAMPLES - OVERLAP_SAMPLES;
  const windows = even.slice(1).map((p) => {
    const c = p.start + HALF_OVERLAP;
    return { c, from: Math.max(0, c - CUT_SEARCH - PCM_RATE), to: Math.min(l.samples, c + CUT_SEARCH + PCM_RATE) };
  });
  const audio = await readRanges(sub, id, l, windows);
  const cuts: number[] = [];
  let start = 0;
  windows.forEach(({ c, from }, k) => {
    const left = count - 1 - k;
    const lead = k === 0 ? HALF_OVERLAP : 0;
    // The remaining parts must still cover the rest of the recording.
    const min = Math.max(start + MIN_STEP, l.samples - HALF_OVERLAP - left * maxStep);
    const max = Math.min(start + maxStep + lead, l.samples - MIN_STEP * left);
    const preferred = Math.min(max, Math.max(min, c));
    const lo = Math.max(min, c - CUT_SEARCH);
    const hi = Math.min(max, c + CUT_SEARCH);
    const cut = hi - lo > PCM_RATE / 2 ? from + quietestCut(audio[k]!, lo - from, hi - from, preferred - from) : preferred;
    cuts.push(cut);
    start = cut;
  });
  return { ...l, cuts };
}

function parseLayout(meta: StageMeta): Layout | null {
  try {
    const l = JSON.parse(meta.metaJson || "{}") as Layout;
    if (l.slice && l.size) {
      const slice = l.slice;
      l.offsets = Array.from({ length: Math.ceil(l.size / slice) }, (_, i) => i * slice);
    }
    return l.storage && l.codec ? l : null;
  } catch {
    return null;
  }
}

function jobOf(uploadId: string, l: Layout): PreparedWavJob {
  const parts = partsOf(l);
  return {
    uploadId,
    partCount: parts.length,
    partStartsSec: parts.map((p) => p.start / PCM_RATE),
    overlapSec: parts.length > 1 ? CHUNK_OVERLAP_SECONDS : 0,
    normalized: l.normalized,
    durationSec: l.samples / PCM_RATE,
  };
}

function progressOf(uploadId: string, meta: StageMeta): PreparedWavJob | PrepareProgress | null {
  const l = parseLayout(meta);
  if (!l) return null;
  if (meta.kind === "wav") return jobOf(uploadId, l);
  if (meta.kind === "preparing") return { prepared: false, prepareStep: l.step, preparedSec: l.samples / PCM_RATE };
  return null;
}

/** Existing prepared job, if this upload was already prepared. */
export async function findPreparedJob(sub: string, uploadId: string): Promise<PreparedWavJob | null> {
  const meta = await assertStageOwner(sub, uploadId);
  if (meta?.kind !== "wav") return null;
  const l = parseLayout(meta);
  return l ? jobOf(uploadId, l) : null;
}

export async function readPreparedWavMeta(sub: string, uploadId: string): Promise<PreparedWavJob> {
  const job = await findPreparedJob(sub, uploadId);
  if (!job) throw expired("Préparation audio expirée. Réimportez le fichier.");
  return job;
}

async function saveLayout(sub: string, id: string, prev: StageMeta, kind: string, l: Layout): Promise<boolean> {
  const rows = await sql(
    `update audio_stage_uploads set kind = $3, meta_json = $4, created_at = now()
     where sub = $1 and upload_id = $2 and coalesce(meta_json, '') = $5
     returning upload_id`,
    [sub, id, kind, JSON.stringify(l.slice ? { ...l, offsets: undefined } : l), prev.metaJson || ""],
  );
  return rows.length > 0;
}

async function currentProgress(sub: string, id: string): Promise<PreparedWavJob | PrepareProgress> {
  const meta = await loadUpload(sub, id);
  const p = meta && progressOf(id, meta);
  if (!p) throw expired();
  return p;
}

/** Decode one window of a PCM WAV without ffmpeg, reading only that range. */
async function reduceWavWindow(src: Source, startSample: number, count: number, sink: PcmSink): Promise<number> {
  const info = parseWavInfo(await readSourceRange(src, 0, 256 * 1024));
  if (!canReduceWav(info)) {
    throw new DiarizeError(
      "ffmpeg indisponible sur le serveur — impossible de convertir cet audio. Exportez en WAV depuis Plaud.",
      503,
    );
  }
  const available = src.size - info.dataStart;
  const dataLen = info.dataSize > 0 && info.dataSize <= available ? info.dataSize : available;
  const frames = Math.floor(dataLen / info.blockAlign);
  const from = Math.floor((startSample / PCM_RATE) * info.sampleRate);
  const to = Math.min(frames, Math.ceil(((startSample + count) / PCM_RATE) * info.sampleRate));
  const reducer = new Pcm16kReducer(info);
  const window = Math.max(1, Math.floor((1024 * 1024) / info.blockAlign));
  let produced = 0;
  for (let f = from; f < to && produced < count * 2; f += window) {
    const a = info.dataStart + f * info.blockAlign;
    const b = info.dataStart + Math.min(to, f + window) * info.blockAlign;
    const pcm = reducer.push(await readSourceRange(src, a, b));
    const take = pcm.subarray(0, Math.min(pcm.length, count * 2 - produced));
    produced += take.length;
    await sink(take);
  }
  return produced;
}

async function decodeWindow(src: Source, ext: string, name: string, startSample: number, count: number, sink: PcmSink) {
  if (!(await hasFfmpeg())) return reduceWavWindow(src, startSample, count, sink);
  if (readsInPlace(src.size)) {
    const from = startSample / PCM_RATE;
    return withStagedSource({ sub: src.sub, id: src.id, ext, layout: async () => src }, async (input) => {
      await input.prepare(from);
      return decodeFileWindow(input.path, from, count / PCM_RATE, sink);
    });
  }
  let started = false;
  try {
    return await withLocalSource(src, ext, (path) => {
      started = true;
      return decodeFileWindow(path, startSample / PCM_RATE, count / PCM_RATE, sink);
    });
  } catch (err) {
    // No writable temp dir: decode a small file in memory instead.
    if (started || err instanceof DiarizeError || !(err as NodeJS.ErrnoException)?.code || src.size > 16 * 1024 * 1024) {
      throw err;
    }
    let seen = 0;
    let produced = 0;
    const from = startSample * 2;
    const to = (startSample + count) * 2;
    await decodeToPcm16k(await readSourceRange(src, 0, src.size), name, async (c) => {
      const a = Math.max(0, from - seen);
      const b = Math.min(c.length, to - seen);
      seen += c.length;
      if (b > a) {
        produced += b - a;
        await sink(c.subarray(a, b));
      }
    });
    return produced;
  }
}

/** Transcode one bounded step into ADPCM rows. */
async function transcodeStep(
  src: Source,
  l: Layout,
  name: string,
  decode: (startSample: number, count: number, sink: PcmSink) => Promise<number> = (a, n, sink) => decodeWindow(src, l.ext, name, a, n, sink),
): Promise<Layout> {
  // Layouts written before stepRows existed used 20-minute steps.
  const stepRows = l.stepRows ?? 39;
  const stepSamples = stepRows * ROW_SAMPLES;
  const firstRow = l.step * stepRows;
  const startSample = l.step * stepSamples;
  const encoder = new AdpcmEncoder();
  let row = Buffer.alloc(ROW_BYTES);
  let fill = 0;
  let rowIndex = firstRow;
  let batch: [number, Buffer][] = [];
  const flush = async () => {
    if (!batch.length) return;
    const values: unknown[] = [src.sub, src.id];
    await claimStaging(src.sub, src.id, batch.reduce((n, [, b]) => n + b.length, 0));
    const tuples = batch.map(([i, b]) => {
      values.push(PREPARED_BASE + i, b);
      return `($1, $2, $${values.length - 1}, $${values.length})`;
    });
    batch = [];
    await sql(
      `insert into audio_stage_parts (sub, upload_id, chunk_index, bytes) values ${tuples.join(", ")}
       on conflict (sub, upload_id, chunk_index) do update set bytes = excluded.bytes`,
      values,
    );
  };
  const store = async (bytes: Uint8Array) => {
    for (let p = 0; p < bytes.length; ) {
      const n = Math.min(ROW_BYTES - fill, bytes.length - p);
      row.set(bytes.subarray(p, p + n), fill);
      fill += n;
      p += n;
      if (fill === ROW_BYTES) {
        batch.push([rowIndex++, row]);
        row = Buffer.alloc(ROW_BYTES);
        fill = 0;
        if (batch.length >= 4) await flush();
      }
    }
  };

  // Decode a little past the step so a full step is never mistaken for the end.
  const lookahead = PCM_RATE;
  let seen = 0;
  const extra: Buffer[] = [];
  await decode(startSample, stepSamples + lookahead, async (c) => {
    const room = Math.max(0, stepSamples * 2 - seen);
    seen += c.length;
    if (room > 0) await store(encoder.push(c.subarray(0, Math.min(room, c.length))));
    if (c.length > room) extra.push(Buffer.from(c.subarray(room)));
  });
  const decoded = Math.floor(seen / 2);
  const finished = decoded < stepSamples + lookahead / 2;
  if (finished) {
    for (const c of extra) await store(encoder.push(c));
    await store(encoder.finish());
  }
  if (fill) batch.push([rowIndex++, row.subarray(0, fill)]);
  await flush();

  const samples = startSample + encoder.samples;
  if (samples > MAX_SAMPLES) throw tooLong();
  if (finished) {
    if (!samples) throw new DiarizeError("ffmpeg a produit un audio vide. Vérifiez le fichier.", 422);
    return { ...l, samples, step: -1 };
  }
  return { ...l, samples, step: l.step + 1 };
}

/** The slices of a streamed file held without a gap from the first one still needed. */
async function heldStream(sub: string, id: string, total: number, s: Stream) {
  const rows = await sql<{ chunk_index: number }>(
    `select chunk_index from audio_stage_parts
     where sub = $1 and upload_id = $2 and chunk_index >= $3 and chunk_index < $4 order by chunk_index asc`,
    [sub, id, s.from, PREPARED_BASE],
  );
  let next = s.from;
  for (const r of rows) {
    if (Number(r.chunk_index) !== next) break;
    next++;
  }
  const have = next >= total ? s.size : next * s.slice;
  const cache = new Map<number, Buffer>();
  const batch = Math.max(1, Math.floor((2 * 1024 * 1024) / s.slice));
  const read = async (start: number, end: number): Promise<Buffer> => {
    const stop = Math.min(end, have);
    if (stop <= start) return Buffer.alloc(0);
    const first = Math.floor(start / s.slice);
    const last = Math.floor((stop - 1) / s.slice);
    for (let i = first; i <= last; i++) {
      if (cache.has(i)) continue;
      let j = i;
      while (j + 1 < next && (j < last || j - i < batch - 1) && !cache.has(j + 1)) j++;
      (await readSlices(sub, id, i, j)).forEach((b, k) => cache.set(i + k, b));
    }
    const parts: Buffer[] = [];
    for (let i = first; i <= last; i++) parts.push(cache.get(i)!);
    const base = first * s.slice;
    return Buffer.concat(parts).subarray(start - base, stop - base);
  };
  const forget = (before: number) => {
    for (const i of cache.keys()) if (i < before) cache.delete(i);
  };
  return { next, have, read, forget };
}

const unstreamable = () =>
  new DiarizeError(`Ce fichier ne peut pas être lu par morceaux au-delà de ${sizeCap(STAGE_MAX_TOTAL_BYTES)}. Exportez-le en MP3 ou découpez-le en fichiers plus courts.`, 422);

async function advanceStream(sub: string, id: string, meta: StageMeta, s: Stream, name: string): Promise<PreparedWavJob | PrepareProgress> {
  const held = await heldStream(sub, id, meta.total, s);
  let layout = parseLayout(meta);
  const ask = (l: Layout | null): PrepareProgress => ({ prepared: false, prepareStep: l?.step ?? 0, preparedSec: (l?.samples ?? 0) / PCM_RATE, need: held.next });
  if (!layout) {
    if (held.have < Math.min(s.size, STREAM_HEAD_BYTES)) return ask(null);
    const index = (await hasFfmpeg()) ? await openFrameIndex(held.read, s.size) : null;
    // A large tag (cover art) may push the first frames further in.
    const early = held.have < s.size && held.have < STREAM_HELD_BYTES / 2;
    if (early && (!index || index.at + 2 * 1024 * 1024 > held.have)) return ask(null);
    if (!index || (held.have < s.size && index.at + 2 * 1024 * 1024 > held.have)) {
      if (s.size > STAGE_MAX_TOTAL_BYTES || meta.total > STAGE_MAX_PARTS) throw unstreamable();
      // Small enough to be held whole, as any other format.
      await sql(`update audio_stage_uploads set meta_json = null where sub = $1 and upload_id = $2 and kind = 'upload'`, [sub, id]);
      return { ...ask(null), whole: true };
    }
    layout = { codec: "adpcm", storage: "rows", dataStart: 0, samples: 0, step: 0, stepRows: STEP_ROWS, ext: index.kind, normalized: true, stream: { ...s, index } };
  }
  const stream = layout.stream!;
  const idx = stream.index!;
  const src: Source = { sub, id, offsets: [], size: s.size };
  const stepRows = layout.stepRows ?? STEP_ROWS;
  const stepSec = (stepRows * ROW_SAMPLES) / PCM_RATE;
  const started = Date.now();
  let next = layout;
  let short = false;

  for (let n = 0; n < PREPARE_MAX_STEPS && next.step >= 0; n++) {
    const spent = Date.now() - started;
    if (n > 0 && spent + spent / n > PREPARE_BUDGET_MS) break;
    const from = next.step * stepSec;
    const end = from + stepSec + 1 + STREAM_TAIL_SEC;
    if (!(await extendPartialIndex(held.read, s.size, held.have, idx, end))) {
      if ((held.next - stream.from) * stream.slice >= STREAM_HELD_BYTES - stream.slice) throw unstreamable();
      short = true;
      break;
    }
    if (idx.broken) throw unstreamable();
    const p = seekPoint(idx, from - STREAM_LEAD_SEC);
    const a = p ? p.at : 0;
    let b = await frameAt(held.read, held.have, idx, end);
    const last = idx.done && b >= idx.at;
    if (last) b = s.size;
    const bytes = await held.read(a, b);
    await ensureStaging(sub, id, stepRows * ROW_BYTES);
    next = await transcodeStep(src, next, name, async (startSample, count, sink) => {
      const made = await decodeFrames(bytes, idx.kind, startSample / PCM_RATE - (p?.sec ?? 0), count / PCM_RATE, sink);
      // Running out of audio in the middle of the file must not cut the recording short.
      if (!last && made < (count - PCM_RATE / 2) * 2) {
        throw new DiarizeError("Ce fichier audio est endommagé et ne peut pas être converti en entier. Exportez-le à nouveau depuis Plaud.", 422);
      }
      return made;
    });
    if (next.step >= 0) {
      trimFrameIndex(idx, next.step * stepSec - STREAM_LEAD_SEC);
      const keep = seekPoint(idx, next.step * stepSec - STREAM_LEAD_SEC);
      stream.from = keep ? Math.floor(keep.at / stream.slice) : 0;
      held.forget(stream.from);
    }
  }

  if (next.step >= 0) {
    if (!(await saveLayout(sub, id, meta, "preparing", next))) return currentProgress(sub, id);
    if (stream.from > 0) {
      await sql(`delete from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index < $3`, [sub, id, stream.from]);
      stagingFreed();
    }
    return short ? ask(next) : { prepared: false, prepareStep: next.step, preparedSec: next.samples / PCM_RATE };
  }
  delete next.stream;
  next = await planCuts(sub, id, next);
  const job = jobOf(id, next);
  if (!(await saveLayout(sub, id, meta, "wav", next))) return currentProgress(sub, id);
  await sql(`delete from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index < $3`, [sub, id, PREPARED_BASE]);
  stagingFreed();
  return job;
}

/**
 * Advance preparation by one bounded step. Idempotent per `prepareStep`:
 * a retry of a step that already finished returns the current state.
 */
type PrepareAsk = {
  sub: string;
  uploadId: string;
  step: number;
  filename?: string;
  /** The client can ask again for the same step while a large file is being opened. */
  canWait?: boolean;
};

/** Longest time one request spends opening a large file before handing over to the next. */
const OPEN_MS = 8_000;

export function prepareStep(opts: PrepareAsk): Promise<PreparedWavJob | PrepareProgress> {
  return guarded(opts.sub, opts.uploadId, () => advance(opts));
}

async function advance(opts: PrepareAsk): Promise<PreparedWavJob | PrepareProgress> {
  const sub = safeSubDir(opts.sub);
  const id = assertUploadId(opts.uploadId);
  const meta = await loadUpload(sub, id);
  if (!meta) throw expired();
  const known = progressOf(id, meta);
  if (known && (!("prepared" in known) || known.prepareStep !== opts.step)) return known;
  if (!known && (meta.kind === "wav" || meta.kind === "preparing")) throw expired();
  const stream = meta.kind === "wav" ? null : streamOf(meta);
  if (stream) {
    try {
      return await advanceStream(sub, id, meta, stream, meta.name || opts.filename || "audio.bin");
    } catch (err) {
      // The same step, asked twice, may have finished meanwhile and erased its slices.
      if (err instanceof DiarizeError && err.code === "expired") {
        const now = await loadUpload(sub, id);
        if (now && now.metaJson !== meta.metaJson) return currentProgress(sub, id);
      }
      throw err;
    }
  }

  const src = await openSource(sub, id, meta);
  const name = meta.name || opts.filename || "audio.bin";
  let layout: Layout;
  if (known) {
    layout = parseLayout(meta)!;
  } else {
    const head = await readSourceRange(src, 0, 256 * 1024);
    const ext = inputExtension(head, name);
    const adpcm = readAdpcmHeader(head);
    const info = parseWavInfo(head);
    let direct: Layout | null = null;
    if (adpcm !== null) {
      const present = Math.floor((src.size - ADPCM_HEADER_BYTES) / ADPCM_BLOCK) * ADPCM_BLOCK_SAMPLES;
      direct = { codec: "adpcm", storage: "source", dataStart: ADPCM_HEADER_BYTES, samples: Math.min(adpcm, present), step: 0, ext, normalized: true };
    } else if (info && isTargetPcmWav16kMono(head)) {
      const available = src.size - info.dataStart;
      const len = info.dataSize > 0 && info.dataSize <= available ? info.dataSize : available;
      direct = { codec: "pcm", storage: "source", dataStart: info.dataStart, samples: Math.floor(len / 2), step: 0, ext, normalized: false };
    }
    if (direct) {
      if (direct.samples > MAX_SAMPLES) throw tooLong();
      if (!direct.samples) throw new DiarizeError("Aucune partie audio après conversion.", 422);
      const slice = src.offsets[1] ?? 0;
      if (src.offsets.length > 1024 && src.offsets.every((o, i) => o === i * slice) && src.size <= slice * src.offsets.length) direct.slice = slice;
      direct.offsets = src.offsets;
      direct.size = src.size;
      direct = await planCuts(sub, id, direct);
      const job = jobOf(id, direct);
      return (await saveLayout(sub, id, meta, "wav", direct)) ? job : currentProgress(sub, id);
    }
    layout = { codec: "adpcm", storage: "rows", dataStart: 0, samples: 0, step: 0, stepRows: STEP_ROWS, ext, normalized: true };
  }

  const started = Date.now();
  const stepBytes = (layout.stepRows ?? 39) * ROW_BYTES;
  if (opts.canWait && readsInPlace(src.size) && (await hasFfmpeg())) {
    const from = (layout.step * (layout.stepRows ?? 39) * ROW_SAMPLES) / PCM_RATE;
    const ready = await withStagedSource({ sub, id, ext: layout.ext, layout: async () => src }, (input) => input.prepare(from, started + OPEN_MS));
    if (!ready) return { prepared: false, prepareStep: layout.step, preparedSec: layout.samples / PCM_RATE, wait: true };
  }
  await ensureStaging(sub, id, stepBytes);
  let next = await transcodeStep(src, layout, name);
  // Chain steps while the next one is expected to end within the budget.
  for (let n = 1; n < PREPARE_MAX_STEPS && next.step >= 0; n++) {
    const spent = Date.now() - started;
    if (spent + spent / n > PREPARE_BUDGET_MS) break;
    await ensureStaging(sub, id, stepBytes);
    next = await transcodeStep(src, next, name);
  }
  if (next.step >= 0) {
    if (!(await saveLayout(sub, id, meta, "preparing", next))) return currentProgress(sub, id);
    return { prepared: false, prepareStep: next.step, preparedSec: next.samples / PCM_RATE };
  }
  next = await planCuts(sub, id, next);
  const job = jobOf(id, next);
  if (!(await saveLayout(sub, id, meta, "wav", next))) return currentProgress(sub, id);
  await dropLocalSource(`${sub}/${id}`);
  await sql(`delete from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index < $3`, [sub, id, PREPARED_BASE]);
  stagingFreed();
  return job;
}

/** PCM of one prepared part, decoded from just the bytes that cover it. */
export async function readPartPcm(sub: string, uploadId: string, index: number): Promise<Uint8Array> {
  const safeSub = safeSubDir(sub);
  const id = assertUploadId(uploadId);
  const meta = await loadUpload(safeSub, id);
  const l = meta?.kind === "wav" ? parseLayout(meta) : null;
  if (!l) throw expired("Préparation audio expirée. Réimportez le fichier.");
  const part = partsOf(l)[index];
  if (!part) throw new DiarizeError("Index de partie audio hors limites.", 400);
  return readRange(safeSub, id, l, part.start, part.end);
}

/** Furthest a cut chosen during the import may move into a pause. */
const WINDOW_SEARCH = PCM_RATE;
const toSample = (ms: number) => Math.round((ms * PCM_RATE) / 1000);

/** Where a cut asked for at `ms` lands. The same `ms` always gives the same sample. */
async function windowCut(sub: string, id: string, l: Layout, ms: number): Promise<number> {
  const at = toSample(ms);
  // Without planned pauses, every cut looks for one now.
  const planned = (l.cuts?.length ? partsOf(l) : [])
    .slice(1)
    .map((p) => p.start + HALF_OVERLAP)
    .find((c) => Math.round((c * 1000) / PCM_RATE) === ms);
  if (planned != null) return planned;
  const from = Math.max(0, at - WINDOW_SEARCH - PCM_RATE);
  const to = Math.min(l.samples, at + WINDOW_SEARCH + PCM_RATE);
  const audio = await readRange(sub, id, l, from, to);
  return from + quietestCut(audio, at - WINDOW_SEARCH - from, at + WINDOW_SEARCH - from, at - from);
}

/** PCM between two cuts chosen during the import, with the usual overlap on inner sides. */
export async function readWindowPcm(
  sub: string,
  uploadId: string,
  w: { fromMs: number; toMs?: number; exactFrom?: boolean },
): Promise<{ pcm: Uint8Array; offsetSec: number }> {
  const safeSub = safeSubDir(sub);
  const id = assertUploadId(uploadId);
  const meta = await loadUpload(safeSub, id);
  const l = meta?.kind === "wav" ? parseLayout(meta) : null;
  if (!l) throw expired("Préparation audio expirée. Réimportez le fichier.");
  const a = toSample(w.fromMs);
  const b = w.toMs == null ? l.samples : toSample(w.toMs);
  if (!(a >= 0 && b > a && b <= l.samples) || b - a > PART_SAMPLES + PCM_RATE) {
    throw new DiarizeError("Fenêtre audio hors limites.", 400);
  }
  const start = a === 0 ? 0 : w.exactFrom ? a : Math.max(0, (await windowCut(safeSub, id, l, w.fromMs)) - HALF_OVERLAP);
  const end = w.toMs == null ? l.samples : Math.min(l.samples, (await windowCut(safeSub, id, l, w.toMs)) + HALF_OVERLAP);
  return { pcm: await readRange(safeSub, id, l, start, end), offsetSec: start / PCM_RATE };
}

/** Several stretches of the prepared recording, in samples. */
export async function readStretches(
  sub: string,
  uploadId: string,
  plan: (samples: number) => { from: number; to: number }[],
): Promise<{ at: number; pcm: Uint8Array }[]> {
  const safeSub = safeSubDir(sub);
  const id = assertUploadId(uploadId);
  const meta = await loadUpload(safeSub, id);
  const l = meta?.kind === "wav" ? parseLayout(meta) : null;
  if (!l) throw expired("Préparation audio expirée. Réimportez le fichier.");
  const ranges = plan(l.samples);
  const audio = await readRanges(safeSub, id, l, ranges);
  return ranges.map((r, i) => ({ at: r.from, pcm: audio[i]! }));
}

async function readRange(safeSub: string, id: string, l: Layout, start: number, end: number): Promise<Uint8Array> {
  const part = { start, end };
  const src: Source = { sub: safeSub, id, offsets: l.offsets ?? [], size: l.size ?? 0 };

  if (l.codec === "pcm") {
    return readSourceRange(src, l.dataStart + part.start * 2, l.dataStart + part.end * 2);
  }
  const firstBlock = Math.floor(part.start / ADPCM_BLOCK_SAMPLES);
  const lastBlock = Math.ceil(part.end / ADPCM_BLOCK_SAMPLES);
  let blocks: Buffer;
  if (l.storage === "source") {
    blocks = await readSourceRange(src, l.dataStart + firstBlock * ADPCM_BLOCK, l.dataStart + lastBlock * ADPCM_BLOCK);
  } else {
    const r0 = Math.floor(firstBlock / ROW_BLOCKS);
    const r1 = Math.floor((lastBlock - 1) / ROW_BLOCKS);
    const joined = Buffer.concat(await readSlices(safeSub, id, PREPARED_BASE + r0, PREPARED_BASE + r1));
    const base = r0 * ROW_BLOCKS;
    blocks = joined.subarray((firstBlock - base) * ADPCM_BLOCK, (lastBlock - base) * ADPCM_BLOCK);
  }
  const pcm = decodeAdpcm(blocks);
  const skip = (part.start - firstBlock * ADPCM_BLOCK_SAMPLES) * 2;
  return pcm.subarray(skip, skip + (part.end - part.start) * 2);
}

/** Several sample ranges in a few queries. */
async function readRanges(sub: string, id: string, l: Layout, ranges: { from: number; to: number }[]): Promise<Uint8Array[]> {
  const offsets = l.offsets ?? [];
  const sliceAt = (byte: number) => sliceIndex(offsets, byte);
  const spans = ranges.map(({ from, to }) => {
    if (l.codec === "pcm") {
      const a = l.dataStart + from * 2;
      const b = l.dataStart + to * 2;
      return { first: sliceAt(a), last: sliceAt(b - 1), a, b, skip: 0 };
    }
    const b0 = Math.floor(from / ADPCM_BLOCK_SAMPLES);
    const b1 = Math.ceil(to / ADPCM_BLOCK_SAMPLES);
    const skip = (from - b0 * ADPCM_BLOCK_SAMPLES) * 2;
    if (l.storage === "source") {
      const a = l.dataStart + b0 * ADPCM_BLOCK;
      const b = l.dataStart + b1 * ADPCM_BLOCK;
      return { first: sliceAt(a), last: sliceAt(Math.min(b, l.size ?? b) - 1), a, b, skip };
    }
    const r0 = Math.floor(b0 / ROW_BLOCKS);
    const r1 = Math.floor((b1 - 1) / ROW_BLOCKS);
    return { first: PREPARED_BASE + r0, last: PREPARED_BASE + r1, a: (b0 - r0 * ROW_BLOCKS) * ADPCM_BLOCK, b: (b1 - r0 * ROW_BLOCKS) * ADPCM_BLOCK, skip };
  });
  const out: Uint8Array[] = [];
  for (let k = 0; k < spans.length; k += 16) {
    const batch = spans.slice(k, k + 16);
    const wanted = new Set<number>();
    for (const sp of batch) for (let i = sp.first; i <= sp.last; i++) wanted.add(i);
    const list = [...wanted];
    const rows = await sql<{ chunk_index: number; bytes: unknown }>(
      `select chunk_index, bytes from audio_stage_parts
       where sub = $1 and upload_id = $2 and chunk_index in (${list.map((_, i) => `$${i + 3}`).join(", ")})`,
      [sub, id, ...list],
    );
    const got = new Map(rows.map((r) => [Number(r.chunk_index), buf(asBytes(r.bytes))]));
    batch.forEach((sp, j) => {
      const chunks: Buffer[] = [];
      for (let i = sp.first; i <= sp.last; i++) {
        const c = got.get(i);
        if (!c) throw expired();
        chunks.push(c);
      }
      const base = l.storage === "source" ? offsets[sp.first]! : 0;
      const bytes = Buffer.concat(chunks).subarray(sp.a - base, sp.b - base);
      const r = ranges[k + j]!;
      out.push(l.codec === "pcm" ? bytes : decodeAdpcm(bytes).subarray(sp.skip, sp.skip + (r.to - r.from) * 2));
    });
  }
  return out;
}

export function pcmToFile(pcm: Uint8Array, name = "audio.wav"): File {
  return new File([wrapPcm16k(pcm) as BlobPart], name, { type: "audio/wav" });
}

/** Sub-range of a part when the client asks for smaller pieces. */
export function subRange(pcm: Uint8Array, subIndex: number, subTotal: number) {
  const pcmLength = pcm.length;
  if (subTotal <= 1) return { start: 0, end: pcmLength, overlapSec: 0 };
  const overlap = Math.min(CHUNK_OVERLAP_SECONDS, SEGMENT_SECONDS / subTotal / 4);
  const overlapBytes = Math.floor(overlap * PCM_RATE) * 2;
  const step = Math.floor(pcmLength / subTotal / 2) * 2;
  const search = Math.floor(step / 8);
  const cutAt = (k: number) => {
    const mid = (k * step) / 2 + overlapBytes / 4;
    return quietestCut(pcm, mid - search, mid + search, mid) * 2 - Math.floor(overlapBytes / 4) * 2;
  };
  const start = subIndex === 0 ? 0 : cutAt(subIndex);
  const end = subIndex === subTotal - 1 ? pcmLength : Math.min(pcmLength, cutAt(subIndex + 1) + overlapBytes);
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
    `insert into audio_stage_results (sub, upload_id, result_key, payload)
     select $1::text, $2::text, $3::text, $4::text where exists (select 1 from audio_stage_uploads where sub = $1 and upload_id = $2)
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
  max = MAX_SPEAKER_REFS,
): Promise<string | null> {
  for (let i = 1; i <= Math.min(max, MAX_SPEAKER_REFS); i++) {
    const name = `S${i}`;
    const rows = await sql<{ name: string }>(
      `insert into audio_stage_speakers (sub, upload_id, name, pcm)
       select $1::text, $2::text, $3::text, $4::bytea where exists (select 1 from audio_stage_uploads where sub = $1 and upload_id = $2)
       on conflict (sub, upload_id, name) do nothing returning name`,
      [safeSubDir(sub), assertUploadId(uploadId), name, buf(pcm)],
    );
    if (rows[0]) return name;
  }
  return null;
}

/** Store a voice sample under exactly the `slot`-th name; false when another part took it. */
export async function claimSpeakerRef(sub: string, uploadId: string, slot: number, pcm: Uint8Array): Promise<string | null> {
  if (slot > MAX_SPEAKER_REFS) return null;
  const name = `S${slot}`;
  const rows = await sql<{ name: string }>(
    `insert into audio_stage_speakers (sub, upload_id, name, pcm)
       select $1::text, $2::text, $3::text, $4::bytea where exists (select 1 from audio_stage_uploads where sub = $1 and upload_id = $2)
     on conflict (sub, upload_id, name) do nothing returning name`,
    [safeSubDir(sub), assertUploadId(uploadId), name, buf(pcm)],
  );
  return rows[0]?.name ?? null;
}

export type ImportProgress = {
  chunkTotal: number;
  /** Slices held while more are needed, as flat [from, to) pairs. */
  staged: number[];
  /** Every slice the import needs has arrived. */
  uploaded: boolean;
  /** The file is sent a stretch at a time. */
  streamed: boolean;
  job: PreparedWavJob | PrepareProgress | null;
};

/** Where an unfinished import stands, or null when it is gone. */
export async function importProgress(sub: string, uploadId: string): Promise<ImportProgress | null> {
  const meta = await assertStageOwner(sub, uploadId);
  if (!meta) return null;
  const job = progressOf(uploadId, meta);
  const stream = meta.kind === "wav" ? null : streamOf(meta);
  if (job && !stream) return { chunkTotal: meta.total, staged: [], uploaded: true, streamed: false, job };
  const rows = await sql<{ chunk_index: number }>(
    `select chunk_index from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index >= $3 and chunk_index < $4 order by chunk_index asc`,
    [meta.sub, uploadId, stream?.from ?? 0, PREPARED_BASE],
  );
  const staged: number[] = [];
  const add = (i: number) => {
    if (staged[staged.length - 1] === i) staged[staged.length - 1] = i + 1;
    else staged.push(i, i + 1);
  };
  if (stream?.from) staged.push(0, stream.from);
  for (const r of rows) add(Number(r.chunk_index));
  const uploaded = staged.length === 2 && staged[0] === 0 && staged[1] === meta.total;
  return { chunkTotal: meta.total, staged, uploaded, streamed: Boolean(stream), job };
}

/** Most bytes of finished parts one response carries. */
const RESULTS_PAGE_BYTES = 256 * 1024;

/** Finished parts of an import after the key `after`, a page at a time. */
export async function finishedParts(sub: string, uploadId: string, after: string): Promise<{ parts: { key: string; payload: string }[]; next: string | null }> {
  const rows = await sql<{ result_key: string; payload: string }>(
    `select result_key, payload from audio_stage_results
     where sub = $1 and upload_id = $2 and result_key > $3 and (result_key like 'openai:w:%' or result_key like 'precision:w:%')
     order by result_key asc limit 65`,
    [safeSubDir(sub), assertUploadId(uploadId), after],
  );
  const parts: { key: string; payload: string }[] = [];
  let bytes = 0;
  for (const r of rows.slice(0, 64)) {
    const n = Buffer.byteLength(r.payload);
    if (parts.length && bytes + n > RESULTS_PAGE_BYTES) break;
    parts.push({ key: r.result_key, payload: r.payload });
    bytes += n;
  }
  return { parts, next: parts.length < rows.length ? parts[parts.length - 1]!.key : null };
}
