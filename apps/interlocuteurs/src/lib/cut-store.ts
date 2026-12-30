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
import { GATEWAY_MAX_BYTES, MAX_AUDIO_SECONDS, MAX_AUDIO_TOLERANCE_SECONDS, PCM_RATE, STAGE_SLICE_LIMIT, STAGE_TOTAL_BYTES } from "./audio-limits";
import {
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
  slowError,
  sourceLabel,
  wavHeader,
  type OutputPlan,
  type Probe,
} from "./cut-ffmpeg";
import { CUT_MAX_OUTPUT_BYTES, CUT_READ_BYTES, PREVIEW_SECONDS, type CutProgress, type CutSourceInfo, type CutTarget } from "./cut-plan";
import { sql } from "./db";
import { DiarizeError } from "./diarize-error";
import { inputExtension } from "./ffmpeg-normalize";
import type { RequestBudget } from "./request-budget";
import { sweepStaleStages } from "./server-mp3-pipeline";

const MAX_SESSIONS = 2;
const PEAKS_BASE = 100_000;
const OUT_BASE = 200_000;
const ANALYZE_STEP_SEC = 300;
/** Further steps are chained in one request only while under this time. */
const CHAIN_MS = 6_000;
const RESERVE_MS = 2_500;
const MAX_SEC = MAX_AUDIO_SECONDS + MAX_AUDIO_TOLERANCE_SECONDS;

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
const tooBig = () => new DiarizeError(`Fichier trop volumineux (max ${STAGE_TOTAL_BYTES / (1024 * 1024)} Mo).`, 422);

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
}

export async function closeCutSession(viewer: string, id: string) {
  await drop(keyOf(viewer, id));
}

export async function touchCutSession(viewer: string, id: string): Promise<boolean> {
  return Boolean(await load(keyOf(viewer, id)));
}

async function putRows(k: Key, rows: [number, Buffer][]) {
  for (let i = 0; i < rows.length; i += 8) {
    const values: unknown[] = [k.sub, k.id];
    const tuples = rows.slice(i, i + 8).map(([n, b]) => {
      values.push(n, b);
      return `($1, $2, $${values.length - 1}, $${values.length})`;
    });
    await sql(
      `insert into audio_stage_parts (sub, upload_id, chunk_index, bytes) values ${tuples.join(", ")}
       on conflict (sub, upload_id, chunk_index) do update set bytes = excluded.bytes`,
      values,
    );
  }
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
  const stats = await sql<{ n: string | number }>(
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

/* Per-instance copy of the uploaded file. */
type Local = { dir: string; path: Promise<string>; used: number; busy: number };
const locals = ((globalThis as { cutLocals?: Map<string, Local> }).cutLocals ??= new Map());
const LOCAL_TTL_MS = 3 * 60 * 1000;

async function dropLocal(key: string) {
  const e = locals.get(key);
  if (!e || e.busy) return;
  locals.delete(key);
  await fs.rm(e.dir, { recursive: true, force: true }).catch(() => undefined);
}

async function withSource<T>(k: Key, s: Session, fn: (path: string) => Promise<T>): Promise<T> {
  const key = `${k.sub}/${k.id}`;
  for (const [other, e] of locals) {
    if (other !== key && (Date.now() - e.used > LOCAL_TTL_MS || locals.size > 2)) await dropLocal(other);
  }
  let e = locals.get(key);
  if (!e) {
    const dir = await fs.mkdtemp(join(tmpdir(), "interlocuteurs-cut-"));
    const path = (async () => {
      const [head] = await getRows(k, 0, 0);
      const file = join(dir, `input.${inputExtension(head!, s.name)}`);
      const fh = await fs.open(file, "w");
      try {
        await fh.writeFile(head!);
        for (let i = 1; i < s.total; i += 16) await fh.writeFile(Buffer.concat(await getRows(k, i, Math.min(s.total, i + 16) - 1)));
      } finally {
        await fh.close();
      }
      return file;
    })();
    const raced = locals.get(key);
    if (raced) {
      path.catch(() => undefined).finally(() => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined));
      e = raced;
    } else {
      e = { dir, path, used: Date.now(), busy: 0 };
      locals.set(key, e);
    }
  }
  const entry = e;
  entry.busy++;
  try {
    let path: string;
    try {
      path = await entry.path;
    } catch (err) {
      if (locals.get(key) === entry) locals.delete(key);
      await fs.rm(entry.dir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    return await fn(path);
  } finally {
    entry.busy--;
    const used = (entry.used = Date.now());
    setTimeout(() => {
      if (locals.get(key)?.used === used) void dropLocal(key);
    }, LOCAL_TTL_MS).unref();
  }
}

const workLeft = (b: RequestBudget) => b.left() - RESERVE_MS;

/* ---------- Analysis ---------- */

type Analysis = {
  probe: Probe;
  peaksPerSec: number;
  step: number;
  samples: number;
  peakCount: number;
  /** Exact length of a WAV reduced in the browser. */
  exactSamples?: number;
  done: boolean;
};

export type AnalyzeReply = { done: false; step: number; analyzedSec: number; guessSec: number | null } | { done: true; info: CutSourceInfo };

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

/** Fine detail for short files, at most about 180 000 peaks for two hours. */
function peaksRate(guess: number | null): number {
  const g = guess ?? MAX_AUDIO_SECONDS;
  return [100, 50, 40, 25].find((r) => r * g <= 180_000) ?? 25;
}

export async function analyzeCutSource(viewer: string, id: string, step: number, budget: RequestBudget): Promise<AnalyzeReply> {
  const k = keyOf(viewer, id);
  const s = await load(k);
  if (!s) throw expired();
  let a: Analysis | null = s.metaJson ? (JSON.parse(s.metaJson) as Analysis) : null;
  if (a && (a.done || a.step !== step)) return replyOf(a, s.name);
  if (!a) {
    const rows = await sql<{ chunk_index: number; len: number }>(
      `select chunk_index, octet_length(bytes) as len from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index < $3 order by chunk_index`,
      [k.sub, k.id, PEAKS_BASE],
    );
    for (let i = 0; i < s.total; i++) {
      if (Number(rows[i]?.chunk_index) !== i) throw new DiarizeError(`Morceau audio manquant (${i + 1}/${s.total}).`, 409, false, `missing:${i}`);
    }
    if (rows.reduce((n, r) => n + Number(r.len), 0) > STAGE_TOTAL_BYTES) throw tooBig();
  }

  const next = await withSource(k, s, async (path) => {
    if (!a) {
      const probe = await probeFile(path, Math.min(10_000, workLeft(budget)));
      // Headers of raw streams only estimate the length; trust the others to refuse early.
      if ((probe.guessSec ?? 0) > MAX_SEC && ["wav", "mov", "flac", "aiff", "caf"].includes(probe.container)) throw tooLong();
      const [head] = await getRows(k, 0, 0);
      const adpcm = readAdpcmHeader(head!);
      a = { probe, peaksPerSec: peaksRate(probe.guessSec), step: 0, samples: 0, peakCount: 0, done: false };
      if (adpcm !== null) a.exactSamples = Math.floor((adpcm * PEAK_RATE) / PCM_RATE);
    }
    let cur: Analysis = a;
    const stepSamples = ANALYZE_STEP_SEC * PEAK_RATE;
    const began = Date.now();
    for (let n = 0; ; n++) {
      const spent = Date.now() - began;
      if (n > 0 && (spent + spent / n > CHAIN_MS || workLeft(budget) < 5_000)) break;
      const meter = new PeakMeter(PEAK_RATE / cur.peaksPerSec, stepSamples + PEAK_RATE);
      await decodePcm(path, cur.step * ANALYZE_STEP_SEC, ANALYZE_STEP_SEC + 1, PEAK_RATE, 1, workLeft(budget), (c) => meter.push(c));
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
  });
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

export async function readPeaks(viewer: string, id: string, offset: number): Promise<Buffer> {
  const k = keyOf(viewer, id);
  const { a } = await ready(k);
  if (!(offset >= 0 && offset < a.peakCount)) throw new DiarizeError("Position hors limites.", 400);
  const per = ANALYZE_STEP_SEC * a.peaksPerSec;
  const first = Math.floor(offset / per);
  const first0 = Math.min(first, a.step - 1);
  const last = Math.min(a.step - 1, Math.floor((offset + CUT_READ_BYTES - 1) / per));
  const rows = await sql<{ bytes: unknown }>(
    `select bytes from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index between $3 and $4 order by chunk_index`,
    [k.sub, k.id, PEAKS_BASE + first0, PEAKS_BASE + last],
  );
  const all = Buffer.concat(rows.map((r) => buf(r.bytes)));
  const from = offset - first0 * per;
  return all.subarray(from, from + CUT_READ_BYTES);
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
};

const JOB = "cut-job";

async function readJob(k: Key): Promise<Job | null> {
  const rows = await sql<{ payload: string }>(`select payload from audio_stage_results where sub = $1 and upload_id = $2 and result_key = $3`, [k.sub, k.id, JOB]);
  return rows[0] ? (JSON.parse(rows[0].payload) as Job) : null;
}

async function saveJob(k: Key, job: Job) {
  await sql(
    `insert into audio_stage_results (sub, upload_id, result_key, payload) values ($1, $2, $3, $4)
     on conflict (sub, upload_id, result_key) do update set payload = excluded.payload`,
    [k.sub, k.id, JOB, JSON.stringify(job)],
  );
}

/** Append to the output, keeping every row but the last exactly CUT_READ_BYTES long. */
async function appendOut(k: Key, size: number, data: Buffer): Promise<number> {
  if (size + data.length > CUT_MAX_OUTPUT_BYTES + 16 * 1024 * 1024) {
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

async function readOut(k: Key, size: number, offset: number, len: number): Promise<Buffer> {
  const end = Math.min(size, offset + len);
  if (end <= offset) return Buffer.alloc(0);
  const first = Math.floor(offset / CUT_READ_BYTES);
  const last = Math.floor((end - 1) / CUT_READ_BYTES);
  const all = Buffer.concat(await getRows(k, OUT_BASE + first, OUT_BASE + last));
  return all.subarray(offset - first * CUT_READ_BYTES, end - first * CUT_READ_BYTES);
}

function progressOf(j: Job): CutProgress {
  const { plan } = j;
  const base: CutProgress = {
    done: j.done,
    step: j.step,
    share: j.done ? 1 : Math.min(0.99, j.covered / ((j.endMs - j.startMs) / 1000)),
    ext: plan.ext,
    mime: plan.mime,
    size: j.done ? j.size : 0,
  };
  if (plan.kind === "pcm") {
    if (plan.note) base.note = plan.note;
    if (j.done) base.header = wavHeader(j.size, plan.rate, plan.channels, plan.bits, plan.float).toString("base64");
  }
  if (plan.kind === "adpcm" && j.done) base.header = Buffer.from(adpcmWavHeader(j.frames)).toString("base64");
  return base;
}

async function collect(path: string, start: number, len: number, rate: number, ch: number, ms: number, codec?: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  await decodePcm(path, start, len, rate, ch, ms, (c) => parts.push(c), codec);
  return Buffer.concat(parts);
}

/** Produce the next window of a piece built in several passes. */
async function nextWindow(path: string, j: Job, windowSec: number, ms: number): Promise<{ data: Buffer; job: Job }> {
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
  throw new Error("unexpected plan");
}

const FIRST_WINDOW = { pcm: 240, adpcm: 600, mp3: 60 };

export async function cutPiece(
  viewer: string,
  id: string,
  req: { cutId: string; startMs: number; endMs: number; target: CutTarget; step: number; careful: boolean },
  budget: RequestBudget,
): Promise<{ progress: CutProgress; body: Buffer }> {
  const k = keyOf(viewer, id);
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(req.cutId)) throw new DiarizeError("Identifiant de morceau invalide.", 400);
  const { s, a } = await ready(k);
  const durationMs = Math.floor((a.samples * 1000) / PEAK_RATE);
  const { startMs } = req;
  const endMs = Math.min(req.endMs, durationMs);
  if (!(startMs >= 0 && endMs - startMs >= 100)) throw new DiarizeError("Bornes du morceau invalides.", 400);

  const finish = async (j: Job, fresh?: Buffer) => ({
    progress: progressOf(j),
    body: !j.done ? Buffer.alloc(0) : fresh ? fresh.subarray(0, CUT_READ_BYTES) : await readOut(k, j.size, 0, CUT_READ_BYTES),
  });

  let job = await readJob(k);
  if (job && job.cutId === req.cutId) {
    if (job.done || job.step !== req.step) return finish(job);
  } else {
    if (req.step > 0) throw new DiarizeError("Export interrompu. Relancez l’export.", 409, false, "restart");
    await sql(`delete from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index >= $3`, [k.sub, k.id, OUT_BASE]);
    await sql(`delete from audio_stage_results where sub = $1 and upload_id = $2 and result_key = $3`, [k.sub, k.id, JOB]);
    const plan = planFor(req.target, a.probe, s.name, (endMs - startMs) / 1000);
    job = { cutId: req.cutId, plan, startMs, endMs, toEnd: endMs >= durationMs - 5, step: 0, done: false, covered: 0, frames: 0, size: 0 };
  }

  const current = job;
  return withSource(k, s, async (path) => {
    let j = current;
    if (j.plan.kind === "copy" || j.plan.kind === "lossless") {
      try {
        const data = await cutWhole(path, j.plan, a.probe, j.startMs / 1000, (j.endMs - j.startMs) / 1000, j.toEnd, workLeft(budget));
        // A piece that fits in one response needs no storage.
        if (data.length > CUT_READ_BYTES) await appendOut(k, 0, data);
        j = { ...j, done: true, step: 1, size: data.length };
        if (data.length > CUT_READ_BYTES) await saveJob(k, j);
        return finish(j, data);
      } catch (err) {
        if (!(err instanceof DiarizeError) || err.code !== "cut") throw err;
        j = { ...j, plan: mp3Plan(a.probe) };
      }
    }
    const kind = j.plan.kind as keyof typeof FIRST_WINDOW;
    let windowSec = FIRST_WINDOW[kind] / (req.careful ? 4 : 1);
    if (j.plan.kind === "pcm") windowSec = Math.min(windowSec, Math.max(10, (24 * 1024 * 1024) / ((j.plan.rate * j.plan.channels * j.plan.bits) / 8)));
    const began = Date.now();
    const parts: Buffer[] = [];
    let slowest = 0;
    for (;;) {
      const t = Date.now();
      const first = parts.length === 0;
      try {
        const w = await nextWindow(path, j, windowSec, first ? Math.min(workLeft(budget), 12_000) : workLeft(budget));
        parts.push(w.data);
        j = w.job;
      } catch (err) {
        if (!(err instanceof DiarizeError) || err.code !== "slow") throw err;
        if (!first) break;
        if (windowSec <= 15 || workLeft(budget) < 4_000) throw slowError();
        windowSec /= 4;
        continue;
      }
      slowest = Math.max(slowest, Date.now() - t);
      if (j.done || Date.now() - began + slowest * 1.5 > CHAIN_MS || workLeft(budget) < slowest * 2 + 1_000) break;
    }
    const data = Buffer.concat(parts);
    const whole = j.done && j.size === 0 && data.length <= CUT_READ_BYTES;
    j = { ...j, step: j.step + 1, size: whole ? data.length : await appendOut(k, j.size, data) };
    if (!j.size) throw new DiarizeError("Ce morceau ne contient pas d’audio.", 422);
    if (!whole) await saveJob(k, j);
    return finish(j, whole ? data : undefined);
  });
}

export async function readCut(viewer: string, id: string, cutId: string, offset: number, len: number): Promise<Buffer> {
  const k = keyOf(viewer, id);
  if (!(await load(k))) throw expired();
  const j = await readJob(k);
  if (!j || j.cutId !== cutId || !j.done) throw new DiarizeError("Export interrompu. Relancez l’export.", 409, false, "restart");
  if (!(offset >= 0 && offset < j.size)) throw new DiarizeError("Position hors limites.", 400);
  return readOut(k, j.size, offset, Math.max(1024, Math.min(CUT_READ_BYTES, len || CUT_READ_BYTES)));
}

/** A short MP3 clip for formats the browser cannot play. */
export async function previewClip(viewer: string, id: string, startMs: number, budget: RequestBudget): Promise<Buffer> {
  const k = keyOf(viewer, id);
  const { s, a } = await ready(k);
  const durationMs = (a.samples * 1000) / PEAK_RATE;
  if (!(startMs >= 0 && startMs < durationMs)) throw new DiarizeError("Position hors limites.", 400);
  const len = Math.min(PREVIEW_SECONDS, (durationMs - startMs) / 1000);
  return withSource(k, s, (path) => encodeMp3(path, { rate: 22050, channels: 1, kbps: 40 }, startMs / 1000, len, workLeft(budget)));
}
