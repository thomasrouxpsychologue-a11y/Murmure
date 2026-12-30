/**
 * Server side of /decoupe: upload slices → waveform analysis in bounded steps →
 * one piece cut at a time, downloaded in slices.
 *
 * State lives in the shared staging tables under its own viewer namespace, so a
 * cutting session never evicts an import and works across server instances.
 */

import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADPCM_BLOCK_SAMPLES, AdpcmEncoder, adpcmWavHeader, readAdpcmHeader } from "./adpcm";
import { GATEWAY_MAX_BYTES, MAX_AUDIO_SECONDS, MAX_AUDIO_TOLERANCE_SECONDS, PCM_RATE, SESSION_AUDIO_SECONDS, sizeCap, STAGE_SLICE_LIMIT, STAGE_TOTAL_BYTES } from "./audio-limits";
import {
  copyFrames,
  cutWhole,
  decodePcm,
  encodeMp3,
  mp3Plan,
  originalPlan,
  PEAK_RATE,
  PeakMeter,
  pcmCodec,
  planFor,
  playMime,
  probeFile,
  samePcm,
  slowError,
  sourceLabel,
  wavHeader,
  windowedPlan,
  type Fit,
  type OutputPlan,
  type Probe,
} from "./cut-ffmpeg";
import { CUT_DESKTOP_EXPORT_BYTES, CUT_HELD_BYTES, CUT_MAX_OUTPUT_BYTES, CUT_READ_BYTES, PREVIEW_SECONDS, type CutProgress, type CutSourceInfo, type CutTarget } from "./cut-plan";
import { sql } from "./db";
import { DiarizeError, isDatabaseFull, isStorageFull } from "./diarize-error";
import { inputExtension } from "./ffmpeg-normalize";
import type { RequestBudget } from "./request-budget";
import { sweepStaleStages } from "./server-mp3-pipeline";
import { claimStaging, ensureStaging, freeOnDatabaseFull, stagingFreed, stagingRoom } from "./stage-budget";
import { dropStagedSource, readsInPlace, withStagedSource, type StagedInput } from "./staged-source";
import { parseWavInfo } from "./wav-split";

const MAX_SESSIONS = 2;
const PEAKS_BASE = 100_000;
const OUT_BASE = 200_000;
const ANALYZE_STEP_SEC = 300;
/** Further steps are chained in one request only while under this time. */
const CHAIN_MS = 6_000;
const RESERVE_MS = 2_500;
/** Longest single ffmpeg run. */
const RUN_MS = 12_000;
/** Most output one request writes to the database. */
const WRITE_BYTES = 24 * 1024 * 1024;
/** After a slower copy of the source from the database, the work waits for the next request. */
const COLD_MS = 5_000;
const DB_LANES = 3;
const MAX_SEC = MAX_AUDIO_SECONDS + MAX_AUDIO_TOLERANCE_SECONDS;
/** Largest piece cut in one pass; larger ones are built a window at a time. */
const ONE_PASS_BYTES = 256 * 1024 * 1024;
/** Longest time one request spends indexing a raw stream. */
const INDEX_MS = 8_000;
const onePass = () => (globalThis as { cutOnePass?: number }).cutOnePass ?? ONE_PASS_BYTES;
/** Pieces expected above this size are fetched while they are cut. */
const STREAM_ABOVE = 32 * 1024 * 1024;
/** Output written ahead of what the browser fetched. */
const STREAM_AHEAD = 16 * 1024 * 1024;
const streamAbove = () => (globalThis as { cutStream?: number }).cutStream ?? STREAM_ABOVE;
const streamAhead = () => Math.min(STREAM_AHEAD, streamAbove());
/** Lets audits stream small pieces. */
export function setStreamBytes(bytes: number | undefined) {
  (globalThis as { cutStream?: number }).cutStream = bytes;
}
/** Lets audits build large-piece exports from small files. */
export function setOnePassBytes(bytes: number | undefined) {
  (globalThis as { cutOnePass?: number }).cutOnePass = bytes;
}

type Key = { sub: string; id: string };

function keyOf(viewer: string, id: string): Key {
  const cleaned = viewer.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  if (!cleaned) throw new DiarizeError("Identité invalide.", 400);
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(id)) throw new DiarizeError("Identifiant de fichier invalide.", 400);
  // Import sessions never contain ":", so the two never meet.
  return { sub: `cut:${cleaned}`, id };
}

const expired = () => new DiarizeError("Le fichier n’est plus sur le serveur.", 410, false, "expired");
const tooLong = () => new DiarizeError(`Enregistrement trop long (max ${MAX_AUDIO_SECONDS / 3600} h).`, 422);
const tooBig = () => new DiarizeError(`Fichier trop volumineux (max ${sizeCap(STAGE_TOTAL_BYTES)}).`, 422);

function buf(v: unknown): Buffer {
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === "string" && v.startsWith("\\x")) return Buffer.from(v.slice(2), "hex");
  throw new DiarizeError("Données audio illisibles.", 500);
}

type Session = { total: number; name: string; metaJson: string };

async function load(k: Key): Promise<Session | null> {
  const rows = await sql<{ chunk_total: number; filename: string | null; meta_json: string | null }>(
    `update audio_stage_uploads set created_at = now() where sub = $1 and upload_id = $2 returning chunk_total, filename, meta_json`,
    [k.sub, k.id],
  );
  const r = rows[0];
  return r ? { total: Number(r.chunk_total), name: r.filename || "audio", metaJson: r.meta_json || "" } : null;
}

async function drop(k: Key) {
  await dropLocal(`${k.sub}/${k.id}`);
  await sql(
    `with p as (delete from audio_stage_parts where sub = $1 and upload_id = $2),
          r as (delete from audio_stage_results where sub = $1 and upload_id = $2)
     delete from audio_stage_uploads where sub = $1 and upload_id = $2`,
    [k.sub, k.id],
  );
  stagingFreed();
}

/** When storage is full, free what this session holds. */
export async function freeCutAfterFull(viewer: string, id: string, err: unknown, outputOnly = false): Promise<void> {
  if (!isStorageFull(err)) return;
  let k: Key;
  try {
    k = keyOf(viewer, id);
  } catch {
    return;
  }
  if (isDatabaseFull(err)) {
    await dropLocal(`${k.sub}/${k.id}`);
    await freeOnDatabaseFull(k.sub, k.id);
    return;
  }
  try {
    if (outputOnly) {
      await sql(`delete from audio_stage_results where sub = $1 and upload_id = $2 and result_key = $3`, [k.sub, k.id, JOB]);
      await clearOut(k);
    } else await drop(k);
  } catch {
    /* freed later by the sweep */
  }
}

export async function closeCutSession(viewer: string, id: string) {
  await drop(keyOf(viewer, id));
}

export async function touchCutSession(viewer: string, id: string): Promise<boolean> {
  return Boolean(await load(keyOf(viewer, id)));
}

async function inLanes<T>(items: T[], fn: (item: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(DB_LANES, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i]!, i);
      }
    }),
  );
}

async function putRows(k: Key, rows: [number, Buffer][]) {
  await claimStaging(k.sub, k.id, rows.reduce((n, [, b]) => n + b.length, 0));
  const batches: [number, Buffer][][] = [];
  for (let i = 0; i < rows.length; i += 8) batches.push(rows.slice(i, i + 8));
  await inLanes(batches, async (batch) => {
    const values: unknown[] = [k.sub, k.id];
    const tuples = batch.map(([n, b]) => {
      values.push(n, b);
      return `($${values.length - 1}::int, $${values.length}::bytea)`;
    });
    // Rows are written only while their session exists, so an evicted session leaves nothing behind.
    await sql(
      `insert into audio_stage_parts (sub, upload_id, chunk_index, bytes)
       select $1::text, $2::text, v.i, v.b from (values ${tuples.join(", ")}) as v(i, b)
       where exists (select 1 from audio_stage_uploads where sub = $1 and upload_id = $2)
       on conflict (sub, upload_id, chunk_index) do update set bytes = excluded.bytes`,
      values,
    );
  });
}

async function getRows(k: Key, first: number, last: number): Promise<Buffer[]> {
  const rows = await sql<{ bytes: unknown }>(
    `select bytes from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index between $3 and $4 order by chunk_index`,
    [k.sub, k.id, first, last],
  );
  if (rows.length !== last - first + 1) throw expired();
  return rows.map((r) => buf(r.bytes));
}

export async function stageCutSlice(viewer: string, id: string, index: number, total: number, bytes: Uint8Array, name: string) {
  const k = keyOf(viewer, id);
  if (!(total >= 1 && total <= STAGE_SLICE_LIMIT && index >= 0 && index < total)) throw new DiarizeError("Index de morceau audio invalide.", 400);
  if (!bytes.length) throw new DiarizeError("Morceau audio vide.", 400);
  if (bytes.length > GATEWAY_MAX_BYTES) throw new DiarizeError("Partie trop volumineuse pour la passerelle.", 413);
  let s = await load(k);
  if (!s) {
    await sweepStaleStages();
    const open = await sql<{ upload_id: string }>(`select upload_id from audio_stage_uploads where sub = $1 and upload_id <> $2 order by created_at desc`, [k.sub, k.id]);
    for (const r of open.slice(MAX_SESSIONS - 1)) await drop({ sub: k.sub, id: r.upload_id });
    await ensureStaging(k.sub, k.id, index < total - 1 ? Math.min(STAGE_TOTAL_BYTES, total * bytes.length) : bytes.length);
    await sql(
      `insert into audio_stage_uploads (sub, upload_id, chunk_total, filename, kind) values ($1, $2, $3, $4, 'cut')
       on conflict (sub, upload_id) do nothing`,
      [k.sub, k.id, total, name.replace(/\u0000/g, "").slice(0, 200) || null],
    );
    s = await load(k);
    if (!s) throw new DiarizeError("Stockage temporaire indisponible.", 503, true);
  }
  if (s.metaJson) return;
  if (s.total !== total) throw new DiarizeError("Nombre de morceaux audio incohérent.", 400);
  const stats =
    total * GATEWAY_MAX_BYTES <= STAGE_TOTAL_BYTES
      ? []
      : await sql<{ n: string | number }>(
          `select coalesce(sum(octet_length(bytes)), 0)::bigint as n from audio_stage_parts
           where sub = $1 and upload_id = $2 and chunk_index < $3 and chunk_index <> $4`,
          [k.sub, k.id, PEAKS_BASE, index],
        );
  if (Number(stats[0]?.n ?? 0) + bytes.length > STAGE_TOTAL_BYTES) {
    await drop(k);
    throw tooBig();
  }
  await putRows(k, [[index, buf(bytes)]]);
}

/* Per-instance copy of the uploaded file. A slow copy resumes in the next request. */
type Local = {
  dir: string;
  file: string;
  /** Upload slices copied so far. */
  copied: number;
  copying: Promise<void> | null;
  used: number;
  busy: number;
  made?: { cutId: string; file: string };
  /** Extension of a large file, which is read in place. */
  inPlace?: string;
};
const locals = ((globalThis as { cutLocals?: Map<string, Local> }).cutLocals ??= new Map());
const LOCAL_TTL_MS = 3 * 60 * 1000;
const COPY_MS = 8_000;

async function dropLocal(key: string) {
  await dropStagedSource(key);
  const e = locals.get(key);
  if (!e || e.busy) return;
  locals.delete(key);
  await fs.rm(e.dir, { recursive: true, force: true }).catch(() => undefined);
}

async function copySource(k: Key, s: Session, e: Local, until: number) {
  if (!e.file) e.file = join(e.dir, `input.${inputExtension((await getRows(k, 0, 0))[0]!, s.name)}`);
  const fh = await fs.open(e.file, e.copied ? "a" : "w");
  try {
    while (e.copied < s.total) {
      const starts: number[] = [];
      for (let i = e.copied; starts.length < DB_LANES && i < s.total; i += 16) starts.push(i);
      const got = (await Promise.all(starts.map((a) => getRows(k, a, Math.min(s.total, a + 16) - 1)))).flat();
      await fh.writeFile(Buffer.concat(got));
      e.copied += got.length;
      if (Date.now() > until) break;
    }
  } finally {
    await fh.close();
  }
}

async function layoutOf(k: Key, s: Session) {
  const rows = await sql<{ len: number }>(
    `select octet_length(bytes) as len from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index < $3 order by chunk_index`,
    [k.sub, k.id, PEAKS_BASE],
  );
  if (rows.length !== s.total) throw expired();
  let size = 0;
  const offsets = rows.map((r) => (size += Number(r.len)) - Number(r.len));
  return { offsets, size };
}

/** Run `fn` on the local copy, or on the stored slices of a large file. With `later`, give up for now when the copy takes long. */
async function withSource<T>(
  k: Key,
  s: Session,
  fn: (path: string, local: Local, staged?: StagedInput) => Promise<T>,
  later?: () => Promise<T> | T,
): Promise<T> {
  const key = `${k.sub}/${k.id}`;
  for (const [other, e] of locals) {
    if (other !== key && (Date.now() - e.used > LOCAL_TTL_MS || locals.size > 2)) await dropLocal(other);
  }
  let e = locals.get(key);
  if (!e) {
    const dir = await fs.mkdtemp(join(tmpdir(), "interlocuteurs-cut-"));
    e = locals.get(key);
    if (e) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    else {
      e = { dir, file: "", copied: 0, copying: null, used: Date.now(), busy: 0 };
      locals.set(key, e);
    }
  }
  const entry = e;
  const asked = Date.now();
  entry.busy++;
  try {
    if (!entry.file && !entry.inPlace) {
      const rows = await sql<{ n: string | number }>(
        `select coalesce(sum(octet_length(bytes)), 0)::bigint as n from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index < $3`,
        [k.sub, k.id, PEAKS_BASE],
      );
      if (readsInPlace(Number(rows[0]?.n ?? 0))) entry.inPlace = inputExtension((await getRows(k, 0, 0))[0]!, s.name);
    }
    if (entry.inPlace) {
      return await withStagedSource({ ...k, ext: entry.inPlace, layout: () => layoutOf(k, s) }, (input) => fn(input.path, entry, input));
    }
    while (entry.copied < s.total) {
      if (later && Date.now() - asked > COPY_MS) return await later();
      entry.copying ??= copySource(k, s, entry, later ? asked + COPY_MS : Infinity).finally(() => (entry.copying = null));
      try {
        await entry.copying;
      } catch (err) {
        if (locals.get(key) === entry) locals.delete(key);
        await fs.rm(entry.dir, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
    }
    if (later && Date.now() - asked > COLD_MS) return await later();
    return await fn(entry.file, entry);
  } finally {
    entry.busy--;
    const used = (entry.used = Date.now());
    setTimeout(() => {
      if (locals.get(key)?.used === used) void dropLocal(key);
    }, LOCAL_TTL_MS).unref();
  }
}

const workLeft = (b: RequestBudget) => b.left() - RESERVE_MS;
const runLeft = (b: RequestBudget) => Math.min(RUN_MS, workLeft(b));
const readLen = (len: number) => Math.max(1024, Math.min(CUT_READ_BYTES, len || CUT_READ_BYTES));

/* ---------- Analysis ---------- */

type Analysis = {
  probe: Probe;
  peaksPerSec: number;
  step: number;
  samples: number;
  peakCount: number;
  /** Exact length of a WAV reduced in the browser. */
  exactSamples?: number;
  /** Where the samples of a PCM WAV sit, when every upload slice but the last has one size. */
  pcm?: { start: number; slice: number; end: number };
  /** Size of the uploaded file, and of its slices when all but the last have one size. */
  bytes?: number;
  slice?: number;
  done: boolean;
};

export type AnalyzeReply =
  | { done: false; step: number; analyzedSec: number; guessSec: number | null; wait?: boolean; indexing?: boolean }
  | { done: true; info: CutSourceInfo };

function infoOf(a: Analysis, name: string): CutSourceInfo {
  const sec = a.samples / PEAK_RATE;
  const o = originalPlan(a.probe, name, sec);
  return {
    durationMs: Math.floor((a.samples * 1000) / PEAK_RATE),
    sourceLabel: sourceLabel(a.probe, name),
    originalExt: o?.ext ?? "mp3",
    originalLabel: o?.label ?? "MP3",
    keepsOriginal: Boolean(o),
    playMime: playMime(a.probe),
    peaksPerSec: a.peaksPerSec,
    peakCount: a.peakCount,
  };
}

const replyOf = (a: Analysis, name: string): AnalyzeReply =>
  a.done ? { done: true, info: infoOf(a, name) } : { done: false, step: a.step, analyzedSec: a.samples / PEAK_RATE, guessSec: a.probe.guessSec };

/** Fine detail for short files, at most about 200 000 peaks for long ones. */
function peaksRate(guess: number | null): number {
  const g = guess ?? SESSION_AUDIO_SECONDS;
  return [100, 50, 40, 25].find((r) => r * g <= 180_000) ?? [20, 10, 8, 5].find((r) => r * g <= 200_000) ?? 4;
}

export async function analyzeCutSource(viewer: string, id: string, step: number, budget: RequestBudget, force = false): Promise<AnalyzeReply> {
  const k = keyOf(viewer, id);
  const s = await load(k);
  if (!s) throw expired();
  let a: Analysis | null = s.metaJson ? (JSON.parse(s.metaJson) as Analysis) : null;
  if (a && (a.done || a.step !== step)) return replyOf(a, s.name);
  let slice = 0;
  let bytes = 0;
  if (!a) {
    const rows = await sql<{ chunk_index: number; len: number }>(
      `select chunk_index, octet_length(bytes) as len from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index < $3 order by chunk_index`,
      [k.sub, k.id, PEAKS_BASE],
    );
    for (let i = 0; i < s.total; i++) {
      if (Number(rows[i]?.chunk_index) !== i) throw new DiarizeError(`Morceau audio manquant (${i + 1}/${s.total}).`, 409, false, `missing:${i}`);
    }
    bytes = rows.reduce((n, r) => n + Number(r.len), 0);
    if (bytes > STAGE_TOTAL_BYTES) throw tooBig();
    const first = Number(rows[0]!.len);
    if (rows.slice(0, -1).every((r) => Number(r.len) === first) && Number(rows[rows.length - 1]!.len) <= first) slice = first;
  }

  let indexing = false;
  const next = await withSource<Analysis | null>(k, s, async (path, _local, staged) => {
    if (staged) {
      const asked = Date.now();
      if (!(await staged.prepare((a?.step ?? 0) * ANALYZE_STEP_SEC, force ? Infinity : asked + INDEX_MS))) {
        indexing = true;
        return null;
      }
      if (!force && Date.now() - asked > COLD_MS) return null;
    }
    if (!a) {
      const probe = await probeFile(path, Math.min(10_000, workLeft(budget)));
      probe.guessSec = staged?.guessSec() ?? probe.guessSec;
      // Headers of raw streams only estimate the length; trust the others to refuse early.
      if ((probe.guessSec ?? 0) > MAX_SEC && ["wav", "mov", "flac", "aiff", "caf"].includes(probe.container)) throw tooLong();
      const [head] = await getRows(k, 0, 0);
      const adpcm = readAdpcmHeader(head!);
      a = { probe, peaksPerSec: peaksRate(probe.guessSec), step: 0, samples: 0, peakCount: 0, done: false, bytes, ...(slice ? { slice } : {}) };
      if (adpcm !== null) a.exactSamples = Math.floor((adpcm * PEAK_RATE) / PCM_RATE);
      const wav = probe.container === "wav" && slice ? parseWavInfo(head!) : null;
      if (wav && wav.blockAlign === (probe.channels * probe.bits) / 8 && wav.sampleRate === probe.rate) a.pcm = { start: wav.dataStart, slice, end: wav.dataSize > 0 ? Math.min(bytes, wav.dataStart + wav.dataSize) : bytes };
    }
    let cur: Analysis = a;
    const stepSamples = ANALYZE_STEP_SEC * PEAK_RATE;
    const began = Date.now();
    for (let n = 0; ; n++) {
      const spent = Date.now() - began;
      if (n > 0 && (spent + spent / n > CHAIN_MS || workLeft(budget) < 5_000)) break;
      if (staged && !(await staged.reach(cur.step * ANALYZE_STEP_SEC, Date.now() + Math.max(1_000, Math.min(INDEX_MS, workLeft(budget) - 8_000))))) {
        if (n > 0) break;
        if (!force) {
          indexing = true;
          return null;
        }
        await staged.reach(cur.step * ANALYZE_STEP_SEC);
      }
      const meter = new PeakMeter(PEAK_RATE / cur.peaksPerSec, stepSamples + PEAK_RATE);
      await decodePcm(path, cur.step * ANALYZE_STEP_SEC, ANALYZE_STEP_SEC + 1, PEAK_RATE, 1, runLeft(budget), (c) => meter.push(c));
      const finished = meter.samples < stepSamples + PEAK_RATE / 2;
      const peaks = finished ? meter.finish() : meter.finish().subarray(0, ANALYZE_STEP_SEC * cur.peaksPerSec);
      if (peaks.length) await putRows(k, [[PEAKS_BASE + cur.step, peaks]]);
      let samples = cur.step * stepSamples + (finished ? meter.samples : stepSamples);
      if (samples > MAX_SEC * PEAK_RATE) throw tooLong();
      if (finished && cur.exactSamples) samples = Math.min(samples, cur.exactSamples);
      cur = { ...cur, step: cur.step + 1, samples, peakCount: cur.peakCount + peaks.length, done: finished };
      if (finished) break;
    }
    return cur;
  }, force ? undefined : () => null);
  if (!next) return { done: false, step, analyzedSec: (a?.samples ?? 0) / PEAK_RATE, guessSec: a?.probe.guessSec ?? null, wait: true, ...(indexing ? { indexing } : {}) };
  if (next.done && next.samples < PEAK_RATE / 10) throw new DiarizeError("Ce fichier ne contient pas d’audio.", 422);
  const saved = await sql(
    `update audio_stage_uploads set meta_json = $3, created_at = now() where sub = $1 and upload_id = $2 and coalesce(meta_json, '') = $4 returning upload_id`,
    [k.sub, k.id, JSON.stringify(next), s.metaJson],
  );
  if (saved.length) return replyOf(next, s.name);
  const now = await load(k);
  if (!now?.metaJson) throw expired();
  return replyOf(JSON.parse(now.metaJson) as Analysis, s.name);
}

async function ready(k: Key): Promise<{ s: Session; a: Analysis }> {
  const s = await load(k);
  if (!s) throw expired();
  const a = s.metaJson ? (JSON.parse(s.metaJson) as Analysis) : null;
  if (!a?.done) throw new DiarizeError("Analyse du fichier inachevée.", 409);
  return { s, a };
}

export async function readPeaks(viewer: string, id: string, offset: number, want = CUT_READ_BYTES): Promise<Buffer> {
  const k = keyOf(viewer, id);
  const len = readLen(want);
  const { a } = await ready(k);
  if (!(offset >= 0 && offset < a.peakCount)) throw new DiarizeError("Position hors limites.", 400);
  const per = ANALYZE_STEP_SEC * a.peaksPerSec;
  const first = Math.floor(offset / per);
  const first0 = Math.min(first, a.step - 1);
  const last = Math.min(a.step - 1, Math.floor((offset + len - 1) / per));
  const rows = await sql<{ bytes: unknown }>(
    `select bytes from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index between $3 and $4 order by chunk_index`,
    [k.sub, k.id, PEAKS_BASE + first0, PEAKS_BASE + last],
  );
  const all = Buffer.concat(rows.map((r) => buf(r.bytes)));
  const from = offset - first0 * per;
  return all.subarray(from, from + len);
}

/* ---------- Cutting ---------- */

type Job = {
  cutId: string;
  plan: OutputPlan;
  startMs: number;
  endMs: number;
  toEnd: boolean;
  step: number;
  done: boolean;
  /** Seconds of the piece covered so far. */
  covered: number;
  /** Output frames (PCM, ADPCM) written so far. */
  frames: number;
  size: number;
  fit: Fit;
  /** Length of a piece built in one pass, while its bytes are being stored. */
  whole?: number;
  /** Byte offset in the source when the piece is read straight from it. */
  direct?: { at: number; slice: number };
  /** The browser fetches the output while it is cut; bytes before `from` are freed. */
  stream?: boolean;
  from?: number;
  /** The browser could stream this piece, should it grow larger than expected. */
  mayStream?: boolean;
  /** Most output held at once when the piece is stored whole. */
  held?: number;
  /** Until when one request owns the current step. */
  lease?: number;
};

const JOB = "cut-job";
const LEASE_MS = 22_000;

async function readJob(k: Key): Promise<{ job: Job; raw: string } | null> {
  const rows = await sql<{ payload: string }>(`select payload from audio_stage_results where sub = $1 and upload_id = $2 and result_key = $3`, [k.sub, k.id, JOB]);
  return rows[0] ? { job: JSON.parse(rows[0].payload) as Job, raw: rows[0].payload } : null;
}

async function saveJob(k: Key, job: Job): Promise<string> {
  const raw = JSON.stringify(job);
  await sql(
    `insert into audio_stage_results (sub, upload_id, result_key, payload)
     select $1::text, $2::text, $3::text, $4::text where exists (select 1 from audio_stage_uploads where sub = $1 and upload_id = $2)
     on conflict (sub, upload_id, result_key) do update set payload = excluded.payload`,
    [k.sub, k.id, JOB, raw],
  );
  return raw;
}

/** Replace the job only if nobody changed it meanwhile. */
async function swapJob(k: Key, was: string, job: Job): Promise<string | null> {
  const raw = JSON.stringify(job);
  const rows = await sql(
    `update audio_stage_results set payload = $4 where sub = $1 and upload_id = $2 and result_key = $3 and payload = $5 returning result_key`,
    [k.sub, k.id, JOB, raw, was],
  );
  return rows.length ? raw : null;
}

const clearOut = async (k: Key) => {
  await sql(`delete from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index >= $3`, [k.sub, k.id, OUT_BASE]);
  stagingFreed();
};

/** Append to the output, keeping every row but the last exactly CUT_READ_BYTES long. */
async function appendOut(k: Key, size: number, data: Buffer, j: Job): Promise<number> {
  const held = j.stream ? CUT_HELD_BYTES : (j.held ?? CUT_HELD_BYTES);
  if (size + data.length > CUT_MAX_OUTPUT_BYTES + 16 * 1024 * 1024 || size + data.length - (j.from ?? 0) > held + 16 * 1024 * 1024) {
    throw new DiarizeError("Morceau trop volumineux pour l’export. Coupez-le en morceaux plus courts ou choisissez MP3.", 422);
  }
  let row = Math.floor(size / CUT_READ_BYTES);
  const tail = size % CUT_READ_BYTES;
  const all = tail ? Buffer.concat([(await getRows(k, OUT_BASE + row, OUT_BASE + row))[0]!.subarray(0, tail), data]) : data;
  const rows: [number, Buffer][] = [];
  for (let o = 0; o < all.length; o += CUT_READ_BYTES) rows.push([OUT_BASE + row++, all.subarray(o, o + CUT_READ_BYTES)]);
  await putRows(k, rows);
  return size + data.length;
}

async function readOut(k: Key, j: Job, offset: number, len: number): Promise<Buffer> {
  const end = Math.min(j.size, offset + len);
  if (end <= offset) return Buffer.alloc(0);
  if (offset < (j.from ?? 0)) throw new DiarizeError("Export interrompu. Relancez l’export.", 409, false, "restart");
  const [base, row, shift] = j.direct ? [0, j.direct.slice, j.direct.at] : [OUT_BASE, CUT_READ_BYTES, 0];
  const first = Math.floor((shift + offset) / row);
  const last = Math.floor((shift + end - 1) / row);
  const all = Buffer.concat(await getRows(k, base + first, base + last));
  return all.subarray(shift + offset - first * row, shift + end - first * row);
}

function progressOf(j: Job, wait = false): CutProgress {
  const { plan } = j;
  const total = (j.endMs - j.startMs) / 1000;
  const share = j.whole ? 0.3 + (0.7 * j.size) / j.whole : j.covered / total;
  const base: CutProgress = {
    done: j.done,
    step: j.step,
    share: j.done ? 1 : Math.min(0.99, share),
    ext: plan.ext,
    mime: plan.mime,
    size: j.done ? j.size : 0,
  };
  if (wait) base.wait = true;
  if (j.stream) base.ready = j.size;
  if ((plan.kind === "pcm" || plan.kind === "mp3" || plan.kind === "frames") && plan.note) base.note = plan.note;
  if (plan.kind === "pcm" && j.done) base.header = wavHeader(j.size, plan.rate, plan.channels, plan.bits, plan.float).toString("base64");
  if (plan.kind === "adpcm" && j.done) base.header = Buffer.from(adpcmWavHeader(j.frames)).toString("base64");
  return base;
}

async function collect(path: string, start: number, len: number, rate: number, ch: number, ms: number, codec?: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  await decodePcm(path, start, len, rate, ch, ms, (c) => parts.push(c), codec);
  return Buffer.concat(parts);
}

/** Produce the next window of a piece built in several passes. */
async function nextWindow(path: string, j: Job, windowSec: number, ms: number, probe: Probe): Promise<{ data: Buffer; job: Job }> {
  const { plan } = j;
  const start = j.startMs / 1000;
  const total = (j.endMs - j.startMs) / 1000;
  const left = total - j.covered;
  // Fold a short remainder into this window.
  const last = left <= windowSec * 1.25;
  const len = last ? left : windowSec;

  if (plan.kind === "pcm") {
    const align = (plan.channels * plan.bits) / 8;
    const want = Math.round((last ? total : j.covered + len) * plan.rate) - j.frames;
    let data = await collect(path, start + j.frames / plan.rate, want / plan.rate + 0.05, plan.rate, plan.channels, ms, pcmCodec(plan.bits, plan.float));
    data = data.subarray(0, Math.min(data.length - (data.length % align), want * align));
    const got = data.length / align;
    const frames = j.frames + got;
    return { data, job: { ...j, frames, covered: frames / plan.rate, done: last || got < want - plan.rate / 10 } };
  }
  if (plan.kind === "adpcm") {
    const blocks = Math.max(1, Math.round((len * PCM_RATE) / ADPCM_BLOCK_SAMPLES)) * ADPCM_BLOCK_SAMPLES;
    const want = last ? Math.round(total * PCM_RATE) - j.frames : Math.min(blocks, Math.round(total * PCM_RATE) - j.frames);
    const pcm = (await collect(path, start + j.frames / PCM_RATE, want / PCM_RATE + 0.05, PCM_RATE, 1, ms)).subarray(0, want * 2);
    const enc = new AdpcmEncoder();
    const data = Buffer.concat([enc.push(pcm), enc.finish()]);
    const frames = j.frames + enc.samples;
    return { data, job: { ...j, frames, covered: frames / PCM_RATE, done: last || enc.samples < want - PCM_RATE / 10 } };
  }
  if (plan.kind === "mp3") {
    // Each window carries a little encoder padding; later windows start where the output really ends.
    const frame = (plan.rate >= 32000 ? 1152 : 576) / plan.rate;
    const data = await encodeMp3(path, plan, start + j.covered, Math.max(frame, len - frame * 1.5), ms);
    const emitted = (data.length * 8) / (plan.kbps * 1000);
    return { data, job: { ...j, covered: j.covered + emitted, done: last || emitted < len - 1 } };
  }
  if (plan.kind === "frames") {
    const data = await copyFrames(path, plan, probe, start + j.covered, len, last && j.toEnd, j.covered ? null : total, ms);
    if (!data.length && !j.covered) throw new DiarizeError("Découpe impossible dans ce format.", 422, false, "cut");
    return { data, job: { ...j, covered: j.covered + len, done: last || !data.length } };
  }
  throw new Error("unexpected plan");
}

const FIRST_WINDOW = { pcm: 240, adpcm: 300, mp3: 60, frames: 600 };

/** About how many bytes a one-pass cut of `seconds` produces. */
function copyBytes(a: Analysis, plan: OutputPlan, seconds: number): number {
  const { rate, channels, bits, kbps } = a.probe;
  if (plan.kind === "lossless" && plan.codec.startsWith("pcm_")) return seconds * rate * channels * (bits / 8);
  const total = a.samples / PEAK_RATE;
  const perSec = a.bytes ? a.bytes / total : (kbps * 1000) / 8;
  // A video's size says little about its sound.
  return seconds * (kbps && perSec > (kbps * 1000) / 4 ? (kbps * 1000) / 8 : perSec);
}

/** About how many bytes a piece will take. */
function expectedBytes(a: Analysis, plan: OutputPlan, seconds: number): number {
  if (plan.kind === "pcm") return (seconds * plan.rate * plan.channels * plan.bits) / 8;
  if (plan.kind === "mp3") return (seconds * plan.kbps * 1000) / 8;
  if (plan.kind === "adpcm") return seconds * 8_100;
  return copyBytes(a, plan, seconds);
}

async function readAt(file: string, at: number, len: number): Promise<Buffer> {
  const fh = await fs.open(file, "r");
  try {
    const b = Buffer.alloc(Math.max(0, len));
    const { bytesRead } = await fh.read(b, 0, b.length, at);
    return b.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export type CutRequest = {
  cutId: string;
  startMs: number;
  endMs: number;
  target: CutTarget;
  step: number;
  careful: boolean;
  /** Do the work now even after a slow copy of the source. */
  force?: boolean;
  /** Length and memory budget of the whole export this piece belongs to. */
  spanMs?: number;
  maxBytes?: number;
  len?: number;
  /** The browser can fetch output while the piece is cut, and holds `have` bytes of it. */
  stream?: boolean;
  have?: number;
};

type CutReply = { progress: CutProgress; body: Buffer };

export async function cutPiece(viewer: string, id: string, req: CutRequest, budget: RequestBudget): Promise<CutReply> {
  const k = keyOf(viewer, id);
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(req.cutId)) throw new DiarizeError("Identifiant de morceau invalide.", 400);
  const { s, a } = await ready(k);
  const durationMs = Math.floor((a.samples * 1000) / PEAK_RATE);
  const { startMs } = req;
  const endMs = Math.min(req.endMs, durationMs);
  if (!(startMs >= 0 && endMs - startMs >= 100)) throw new DiarizeError("Bornes du morceau invalides.", 400);
  const seconds = (endMs - startMs) / 1000;
  const len = readLen(req.len ?? CUT_READ_BYTES);
  const restart = () => new DiarizeError("Export interrompu. Relancez l’export.", 409, false, "restart");

  const reply = async (j: Job, fresh?: Buffer, wait = false): Promise<CutReply> => ({
    progress: progressOf(j, wait),
    body: !j.done || j.stream ? Buffer.alloc(0) : fresh ? fresh.subarray(0, len) : await readOut(k, j, 0, len),
  });
  const latest = async (wait = false) => {
    const now = await readJob(k);
    if (!now || now.job.cutId !== req.cutId) throw (await load(k)) ? restart() : expired();
    return reply(now.job, undefined, wait && !now.job.done);
  };

  let held = await readJob(k);
  let job: Job;
  const roomOf = (j: { fit: Fit; held?: number }) => ({ seconds, bytes: Math.min(CUT_MAX_OUTPUT_BYTES, j.held ?? Infinity, (j.fit.bytes * seconds) / j.fit.seconds) });
  if (held && held.job.cutId === req.cutId) {
    job = held.job;
    if (job.done || job.step !== req.step) return reply(job);
    if ((job.lease ?? 0) > Date.now()) {
      // An earlier attempt at this step is still running.
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const now = await readJob(k);
        if (!now || now.job.cutId !== req.cutId) throw restart();
        if (now.job.done || now.job.step !== req.step) return reply(now.job);
        if (!now.job.lease) break;
      }
      return latest(true);
    }
  } else {
    if (req.step > 0) throw restart();
    const fit = {
      seconds: Math.min(durationMs, Math.max(endMs - startMs, req.spanMs || 0)) / 1000,
      bytes: Math.min(CUT_DESKTOP_EXPORT_BYTES, Math.max(16 * 1024 * 1024, req.maxBytes || CUT_DESKTOP_EXPORT_BYTES)),
    };
    if (held) {
      await sql(`delete from audio_stage_results where sub = $1 and upload_id = $2 and result_key = $3`, [k.sub, k.id, JOB]);
      await clearOut(k);
      held = null;
    }
    let plan = planFor(req.target, a.probe, s.name, seconds, fit, req.careful);
    const expected = expectedBytes(a, plan, seconds);
    const stream = Boolean(req.stream) && expected > streamAbove();
    let keep: number | undefined;
    if (!stream && !req.stream) {
      // A page from before streamed exports needs the whole piece stored.
      keep = Math.max(16 * 1024 * 1024, Math.min(CUT_HELD_BYTES, await stagingRoom()));
      plan = planFor(req.target, a.probe, s.name, seconds, { seconds, bytes: Math.min(keep, (fit.bytes * seconds) / fit.seconds) }, req.careful);
    }
    const limit = (plan.kind === "copy" || plan.kind === "lossless") && keep !== undefined && copyBytes(a, plan, seconds) > keep + 8 * 1024 * 1024;
    if ((plan.kind === "copy" || plan.kind === "lossless") && (readsInPlace(a.bytes ?? 0) || limit)) {
      const room = roomOf({ fit, held: keep });
      const size = copyBytes(a, plan, seconds);
      const direct = a.probe.container === "mp3" && a.probe.codec === "mp3" && a.slice;
      if (size > room.bytes + Math.min(8 * 1024 * 1024, room.bytes / 10)) {
        // Too large for this device as it is: a lighter MP3 fits.
        const mp3 = mp3Plan(a.probe, room);
        plan = mp3.kind === "mp3" ? { ...mp3, note: `Export converti en MP3 ${mp3.kbps} kbit/s pour tenir dans la mémoire de cet appareil.` } : mp3;
      } else if (size > onePass() && !direct) plan = windowedPlan(plan, a.probe, room);
    }
    job = { cutId: req.cutId, plan, startMs, endMs, toEnd: endMs >= durationMs - 5, step: 0, done: false, covered: 0, frames: 0, size: 0, fit };
    if (stream) job = { ...job, stream: true, from: 0 };
    else if (keep !== undefined) job.held = keep;
    else job.mayStream = true;
    if (a.pcm && plan.kind === "pcm" && samePcm(plan, a.probe)) {
      const align = (plan.channels * plan.bits) / 8;
      const at = a.pcm.start + Math.round((startMs / 1000) * plan.rate) * align;
      const frames = Math.round(seconds * plan.rate);
      const room = Math.floor((a.pcm.end - at) / align);
      if (room > 0 && room >= frames - plan.rate / 100) {
        const n = Math.min(frames, room);
        job = { ...job, done: true, step: 1, frames: n, size: n * align, direct: { at, slice: a.pcm.slice }, stream: undefined, from: undefined };
        await saveJob(k, job);
        return reply(job);
      }
    }
  }

  // Claim this step, so a retry arriving meanwhile waits for it.
  const claimed: Job = { ...job, lease: Date.now() + LEASE_MS };
  if (job.stream) {
    const have = Math.min(job.size, Math.max(0, req.have || 0));
    claimed.from = Math.max(job.from ?? 0, Math.floor(have / CUT_READ_BYTES) * CUT_READ_BYTES);
  }
  const ahead = (j: Job) => (j.stream ? j.size - (j.from ?? 0) >= streamAhead() : Boolean(j.mayStream) && j.size > streamAbove());
  let mine: string | null;
  if (held) mine = await swapJob(k, held.raw, claimed);
  else {
    mine = JSON.stringify(claimed);
    const rows = await sql(
      `insert into audio_stage_results (sub, upload_id, result_key, payload) values ($1, $2, $3, $4) on conflict (sub, upload_id, result_key) do nothing returning result_key`,
      [k.sub, k.id, JOB, mine],
    );
    if (!rows.length) mine = null;
  }
  if (!mine) return latest(true);
  const lock = mine;
  const commit = async (j: Job, fresh?: Buffer, wait = false) => {
    const rest: Job = { ...j, lease: undefined };
    if (rest.mayStream && !rest.direct && rest.size > streamAbove()) Object.assign(rest, { stream: true, from: 0, mayStream: undefined });
    return (await swapJob(k, lock, rest)) ? reply(rest, fresh, wait) : latest();
  };

  // A piece that fits in one response is not stored; a retry builds it again.
  const inline = async (j: Job, data: Buffer) => {
    await sql(`delete from audio_stage_results where sub = $1 and upload_id = $2 and result_key = $3 and payload = $4`, [k.sub, k.id, JOB, lock]);
    return reply({ ...j, done: true, step: j.step + 1, size: data.length, stream: undefined }, data);
  };

  try {
    if ((claimed.from ?? 0) > (job.from ?? 0)) {
      await sql(`delete from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index >= $3 and chunk_index < $4`, [k.sub, k.id, OUT_BASE, OUT_BASE + claimed.from! / CUT_READ_BYTES]);
      stagingFreed();
    }
    if (ahead(claimed)) return await commit({ ...claimed, step: claimed.step + 1 });
    return await withSource<CutReply>(k, s, async (path, local, staged) => {
      let j = claimed;
      const began = Date.now();
      const spent = () => Date.now() - began;
      const room = roomOf(j);
      const indexUntil = req.force ? Infinity : began + INDEX_MS;
      const wait = async () => {
        const r = await commit(claimed, undefined, true);
        if (r.progress.wait) r.progress.indexing = true;
        return r;
      };

      if (staged) {
        if (j.plan.kind === "copy" && j.plan.mux === "mp3" && a.slice && !j.whole && copyBytes(a, j.plan, seconds) > onePass()) {
          const r = await staged.mp3Frames(j.startMs / 1000, j.toEnd ? null : j.endMs / 1000, indexUntil);
          if (r === "wait") return wait();
          if (r) return commit({ ...j, done: true, step: j.step + 1, size: r.end - r.at, direct: { at: r.at, slice: a.slice }, stream: undefined, from: undefined });
        }
        if (!(await staged.prepare(j.startMs / 1000 + j.covered, indexUntil))) return wait();
        if (!req.force && spent() > COLD_MS) return commit(claimed, undefined, true);
      }

      if (j.plan.kind === "copy" || j.plan.kind === "lossless") {
        if (local.made && local.made.cutId !== j.cutId) {
          await fs.rm(local.made.file, { force: true }).catch(() => undefined);
          local.made = undefined;
        }
        const file = join(local.dir, `made-${j.cutId}`);
        let total = local.made ? await fs.stat(file).then((st) => st.size, () => 0) : 0;
        if (!total) {
          local.made = undefined;
          try {
            if (staged && copyBytes(a, j.plan, seconds) > onePass()) throw new DiarizeError("Morceau trop volumineux.", 422, false, "large");
            total = await cutWhole(path, j.plan, a.probe, j.startMs / 1000, seconds, j.toEnd, runLeft(budget), file);
            local.made = { cutId: j.cutId, file };
          } catch (err) {
            if (!(err instanceof DiarizeError) || (err.code !== "cut" && err.code !== "slow" && err.code !== "large")) throw err;
            if (j.whole) throw restart();
            if (err.code === "slow" && !req.careful) throw err;
            const lighter = err.code === "slow" && j.plan.kind === "lossless" ? planFor(req.target, a.probe, s.name, seconds, j.fit, true) : null;
            const mp3 = mp3Plan(a.probe, room);
            const fallback = lighter?.kind === "copy" ? lighter : staged && err.code !== "cut" ? windowedPlan(j.plan, a.probe, room) : mp3.kind === "mp3" ? { ...mp3, note: `Le format ${j.plan.label} n’a pas pu être conservé : export en MP3.` } : mp3;
            j = { ...j, plan: fallback };
            if (err.code === "slow") return commit({ ...j, step: j.step + 1 });
          }
        }
        if (total) {
          if (j.whole && j.whole !== total) throw restart();
          const drop = async () => {
            await fs.rm(file, { force: true }).catch(() => undefined);
            local.made = undefined;
          };
          if (total <= len && !j.size) {
            const data = await fs.readFile(file);
            await drop();
            return inline(j, data);
          }
          const stepBytes = Math.max(1, Math.floor((j.stream ? streamAhead() / 2 : WRITE_BYTES / 3) / CUT_READ_BYTES)) * CUT_READ_BYTES;
          let size = j.size;
          do size = await appendOut(k, size, await readAt(file, size, Math.min(stepBytes, total - size)), j);
          while (size < total && size - j.size < WRITE_BYTES * 2 && !ahead({ ...j, size }) && spent() < CHAIN_MS && workLeft(budget) > 6_000);
          const done = size >= total;
          const head = done && !j.stream ? await readAt(file, 0, len) : undefined;
          if (done) await drop();
          return commit({ ...j, whole: total, size, done, step: j.step + 1 }, head);
        }
      }

      const kind = j.plan.kind as keyof typeof FIRST_WINDOW;
      let windowSec = FIRST_WINDOW[kind] / (req.careful ? 4 : 1);
      if (j.plan.kind === "pcm") windowSec = Math.min(windowSec, Math.max(5, (8 * 1024 * 1024) / ((j.plan.rate * j.plan.channels * j.plan.bits) / 8)));
      if (j.plan.kind === "frames") windowSec = Math.min(windowSec, Math.max(10, (8 * 1024 * 1024) / Math.max(1, copyBytes(a, j.plan, 1))));
      let slowest = 0;
      let written = 0;
      for (;;) {
        const t = Date.now();
        let w: { data: Buffer; job: Job };
        try {
          await staged?.reach(j.startMs / 1000 + j.covered);
          w = await nextWindow(path, j, windowSec, runLeft(budget), a.probe);
        } catch (err) {
          if (err instanceof DiarizeError && err.code === "cut" && j.plan.kind === "frames" && !j.size) {
            const mp3 = mp3Plan(a.probe, room);
            return commit({ ...j, plan: mp3.kind === "mp3" ? { ...mp3, note: `Le format ${j.plan.label} n’a pas pu être conservé : export en MP3.` } : mp3, step: j.step + 1 });
          }
          if (!(err instanceof DiarizeError) || err.code !== "slow") throw err;
          if (written) break;
          if (windowSec <= 15 || workLeft(budget) < 6_000) throw slowError();
          windowSec /= 4;
          continue;
        }
        if (!written && w.job.done && w.job.size === 0 && w.data.length <= len) {
          if (!w.data.length) throw new DiarizeError("Ce morceau ne contient pas d’audio.", 422);
          return inline(w.job, w.data);
        }
        j = { ...w.job, size: await appendOut(k, w.job.size, w.data, w.job) };
        written += w.data.length;
        slowest = Math.max(slowest, Date.now() - t);
        if (j.done || !w.data.length || written >= WRITE_BYTES || ahead(j) || spent() + slowest * 1.5 > CHAIN_MS || workLeft(budget) < slowest * 2 + 2_000) break;
      }
      if (!j.size) throw new DiarizeError("Ce morceau ne contient pas d’audio.", 422);
      return commit({ ...j, step: j.step + 1 });
    }, req.force ? undefined : () => commit(claimed, undefined, true));
  } catch (err) {
    await swapJob(k, lock, { ...claimed, lease: undefined }).catch(() => undefined);
    throw err;
  }
}

export async function readCut(viewer: string, id: string, cutId: string, offset: number, len: number): Promise<Buffer> {
  const k = keyOf(viewer, id);
  if (!(await load(k))) throw expired();
  const j = (await readJob(k))?.job;
  if (!j || j.cutId !== cutId || !(j.done || j.stream)) throw new DiarizeError("Export interrompu. Relancez l’export.", 409, false, "restart");
  if (!(offset >= 0 && offset < j.size)) throw new DiarizeError("Position hors limites.", 400);
  return readOut(k, j, offset, readLen(len));
}

/** A short MP3 clip for formats the browser cannot play. */
export async function previewClip(viewer: string, id: string, startMs: number, budget: RequestBudget): Promise<Buffer> {
  const k = keyOf(viewer, id);
  const { s, a } = await ready(k);
  const durationMs = (a.samples * 1000) / PEAK_RATE;
  if (!(startMs >= 0 && startMs < durationMs)) throw new DiarizeError("Position hors limites.", 400);
  const len = Math.min(PREVIEW_SECONDS, (durationMs - startMs) / 1000);
  return withSource(k, s, async (path, _local, staged) => {
    await staged?.reach(startMs / 1000, Date.now() + INDEX_MS);
    return encodeMp3(path, { rate: 22050, channels: 1, kbps: 40 }, startMs / 1000, len, runLeft(budget));
  });
}
