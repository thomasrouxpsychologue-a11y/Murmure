/**
 * Large uploads read by ffmpeg straight from the database.
 *
 * A private HTTP server on the loopback interface answers ffmpeg's range
 * requests with just the slices they cover, so a file of any size opens at
 * once on any server instance and never fills the temporary disk.
 *
 * Where the host forbids that server, the same reads go through temporary
 * files: only the stretch needed for raw MP3 and AAC streams, the whole file
 * for other containers when the disk has room for it.
 */

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WHOLE_COPY_BYTES } from "./audio-limits";
import { sql } from "./db";
import { DiarizeError } from "./diarize-error";
import { extendFrameIndex, frameAt, openFrameIndex, seekPoint, type FrameIndex } from "./frame-index";

/** Real media containers only: playlists and scripts could make ffmpeg open other files or addresses. */
export const MEDIA_DEMUXERS =
  "mp3,wav,w64,mov,aac,loas,ogg,flac,matroska,caf,aiff,amr,asf,ac3,eac3,au,avi,flv,mpeg,mpegts,wv,ape,tta,mpc,mpc8,rm,gsm,voc,dsf,oma,mxf,dts,qcp,xwma";

const CACHE_BYTES = 64 * 1024 * 1024;
const FETCH_BYTES = 1536 * 1024;
const IDLE_MS = 2 * 60 * 1000;
const INDEX_KEY = "frame-index";
/** Lead-in decoded before the wanted moment, so the decoder has settled. */
const LEAD_SEC = 2;
/** Extra audio copied after a stretch read from a temporary file. */
const TAIL_SEC = 3;
/** Head of a raw stream copied to learn its format. */
const PROBE_BYTES = 4 * 1024 * 1024;
const CHECK_MS = 6_000;
/** A failed check of the loopback server is tried again after this time. */
const RECHECK_MS = 10 * 60_000;
/** Temporary disk left free beside a copied file. */
const DISK_MARGIN = 64 * 1024 * 1024;
const COPY_LANES = 3;

type Hub = {
  server: Promise<number>;
  sources: Map<string, StagedSource>;
  byKey: Map<string, StagedSource>;
  copyLimit?: number;
  /** Runs ffmpeg on an address; true when it decoded audio. */
  check?: (url: string, ms: number) => Promise<boolean>;
  checked?: { ok: Promise<boolean>; at: number };
  probe?: string;
  forced?: "files";
  disk?: number;
};
const hub: Hub = ((globalThis as { stagedHub?: Hub }).stagedHub ??= { server: null as unknown as Promise<number>, sources: new Map(), byKey: new Map() });

/** Whether a file of this size is read in place. */
export function readsInPlace(size: number): boolean {
  return size > (hub.copyLimit ?? WHOLE_COPY_BYTES);
}

/** Lets audits exercise this path on small files. */
export function setWholeCopyLimit(bytes: number | undefined) {
  hub.copyLimit = bytes;
}

/** Lets audits act as a host without loopback server, or with little temporary disk. */
export function setStagedFallback(files: boolean, disk?: number) {
  hub.forced = files ? "files" : undefined;
  hub.disk = disk;
}

/** How to make sure ffmpeg really reaches the loopback server. */
export function setLoopbackCheck(check: (url: string, ms: number) => Promise<boolean>) {
  hub.check = check;
}

/** A tenth of a second of silence. */
function probeWav(): Buffer {
  const n = 3200;
  const h = Buffer.alloc(44 + n);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + n, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(n, 40);
  return h;
}

async function checkLoopback(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const run = (async () => {
      const p = await port();
      if (!hub.check) return true;
      hub.probe ??= randomBytes(16).toString("hex");
      return hub.check(`http://127.0.0.1:${p}/${hub.probe}/0/input.wav`, CHECK_MS);
    })();
    const ok = await Promise.race([run, new Promise<boolean>((r) => (timer = setTimeout(() => r(false), CHECK_MS + 1_000)))]);
    if (!ok) console.warn("loopback server unreachable, large files go through temporary files");
    return ok;
  } catch (err) {
    console.warn("loopback server unavailable, large files go through temporary files", err instanceof Error ? err.message : err);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Whether ffmpeg can read through the loopback server on this host. */
export async function loopbackWorks(): Promise<boolean> {
  if (hub.forced) return false;
  if (hub.checked && Date.now() - hub.checked.at > RECHECK_MS) {
    const was = hub.checked;
    if (!(await was.ok) && hub.checked === was) hub.checked = undefined;
  }
  hub.checked ??= { ok: checkLoopback(), at: Date.now() };
  return hub.checked.ok;
}

const noDisk = (size: number) =>
  new DiarizeError(
    `Le serveur ne peut pas ouvrir ce fichier de ${Math.round(size / (1024 * 1024))} Mo pour le moment (espace disque temporaire insuffisant). Exportez-le en MP3, qui se lit par morceaux, ou découpez-le en fichiers de moins de ${WHOLE_COPY_BYTES / (1024 * 1024)} Mo.`,
    422,
    false,
    "no_disk",
  );

const gone = () => new DiarizeError("Fichier audio expiré sur le serveur. Réimportez-le.", 410, false, "expired");

function buf(v: unknown): Buffer {
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === "string" && v.startsWith("\\x")) return Buffer.from(v.slice(2), "hex");
  throw new DiarizeError("Données audio illisibles.", 500);
}

class StagedSource {
  readonly token = randomBytes(16).toString("hex");
  url = "";
  busy = 0;
  used = Date.now();
  failure: unknown = null;
  /** Requests ffmpeg made to the loopback server. */
  hits = 0;
  /** Set when reads go through temporary files. */
  disk: { dir: string; whole: string; copied: number; copying: Promise<void> | null; parts: string[]; seq: number } | null = null;
  index: FrameIndex | null = null;
  scanning: Promise<unknown> = Promise.resolve();
  private indexed = false;
  private savedAt = -1;
  private cache = new Map<number, Buffer>();
  private cached = 0;
  private loading = new Map<number, Promise<void>>();

  constructor(
    readonly key: string,
    private readonly sub: string,
    private readonly id: string,
    private readonly offsets: number[],
    readonly size: number,
    readonly ext: string,
  ) {}

  private sliceAt(byte: number): number {
    let lo = 0;
    let hi = this.offsets.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.offsets[mid]! <= byte) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  private endOf(i: number) {
    return this.offsets[i + 1] ?? this.size;
  }

  private load(first: number, bytes: number): Promise<void> {
    const pending = this.loading.get(first);
    if (pending) return pending;
    let last = first;
    while (last + 1 < this.offsets.length && this.endOf(last) - this.offsets[first]! < bytes && !this.cache.has(last + 1) && !this.loading.has(last + 1)) last++;
    const job = sql<{ chunk_index: number; bytes: unknown }>(
      `select chunk_index, bytes from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index between $3 and $4 order by chunk_index`,
      [this.sub, this.id, first, last],
    )
      .then((rows) => {
        if (rows.length !== last - first + 1) throw gone();
        for (const r of rows) {
          const i = Number(r.chunk_index);
          if (this.cache.has(i)) continue;
          const b = buf(r.bytes);
          this.cache.set(i, b);
          this.cached += b.length;
        }
        for (const [i, b] of this.cache) {
          if (this.cached <= CACHE_BYTES) break;
          // The head of the file is read again by every ffmpeg run.
          if (i < 2) continue;
          this.cache.delete(i);
          this.cached -= b.length;
        }
      })
      .finally(() => {
        for (let i = first; i <= last; i++) this.loading.delete(i);
      });
    for (let i = first; i <= last; i++) this.loading.set(i, job);
    return job;
  }

  async slice(i: number, ahead: number): Promise<Buffer> {
    let b = this.cache.get(i);
    if (!b) {
      await this.load(i, ahead);
      b = this.cache.get(i) ?? (await this.load(i, 1).then(() => this.cache.get(i)));
      if (!b) throw gone();
    }
    this.cache.delete(i);
    this.cache.set(i, b);
    return b;
  }

  prefetch(i: number) {
    if (i < this.offsets.length && !this.cache.has(i) && !this.loading.has(i)) this.load(i, FETCH_BYTES).catch(() => undefined);
  }

  read = async (start: number, end: number): Promise<Buffer> => {
    const stop = Math.min(end, this.size);
    if (stop <= start) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    for (let i = this.sliceAt(start); i < this.offsets.length && this.offsets[i]! < stop; i++) {
      const b = await this.slice(i, Math.max(stop - this.offsets[i]!, 256 * 1024));
      const o = this.offsets[i]!;
      parts.push(b.subarray(Math.max(0, start - o), Math.min(b.length, stop - o)));
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  };

  /** Free temporary disk for `bytes` more, or fail clearly. */
  async needDisk(bytes: number) {
    const free = async () => {
      if (hub.disk !== undefined) return hub.disk;
      const st = await fs.statfs(this.disk!.dir).catch(() => null);
      return st ? Number(st.bavail) * Number(st.bsize) : Infinity;
    };
    const margin = hub.disk !== undefined ? 0 : DISK_MARGIN;
    if ((await free()) >= bytes + margin) return;
    for (const [k, s] of hub.byKey) if (s !== this && s.disk) await dropStagedSource(k);
    if ((await free()) < bytes + margin) throw noDisk(this.size);
  }

  /** Append slices from `first` to the file until `until`; returns the next slice. */
  async copySlices(file: string, first: number, last: number, from: number, to: number, until: number, progress?: (next: number) => void): Promise<number> {
    const fh = await fs.open(file, first > 0 && progress ? "a" : "w");
    try {
      let i = first;
      while (i <= last) {
        const spans: [number, number][] = [];
        for (let a = i; a <= last && spans.length < COPY_LANES; ) {
          let b = a;
          while (b < last && this.endOf(b) - this.offsets[a]! < FETCH_BYTES) b++;
          spans.push([a, b]);
          a = b + 1;
        }
        const got = await Promise.all(
          spans.map(async ([a, b]) => {
            const rows = await sql<{ bytes: unknown }>(
              `select bytes from audio_stage_parts where sub = $1 and upload_id = $2 and chunk_index between $3 and $4 order by chunk_index`,
              [this.sub, this.id, a, b],
            );
            if (rows.length !== b - a + 1) throw gone();
            const base = this.offsets[a]!;
            return Buffer.concat(rows.map((r) => buf(r.bytes))).subarray(Math.max(0, from - base), to - base);
          }),
        );
        await fh.writeFile(Buffer.concat(got));
        i = spans[spans.length - 1]![1] + 1;
        progress?.(i);
        if (Date.now() > until) break;
      }
      return i;
    } finally {
      await fh.close();
    }
  }

  /** Copy the whole file to disk. False when `deadline` came first. */
  async copyWhole(deadline: number): Promise<boolean> {
    const d = this.disk!;
    while (d.copied < this.offsets.length) {
      if (!d.copying) {
        if (d.copied && Date.now() > deadline) return false;
        d.copying = (async () => {
          try {
            if (!d.copied) await this.needDisk(this.size);
            await this.copySlices(d.whole, d.copied, this.offsets.length - 1, 0, this.size, deadline, (n) => (d.copied = n));
          } catch (err) {
            d.copied = 0;
            await fs.rm(d.whole, { force: true }).catch(() => undefined);
            throw diskError(err, this.size);
          }
        })().finally(() => (d.copying = null));
      }
      await d.copying;
      if (d.copied < this.offsets.length && Date.now() > deadline) return false;
    }
    return true;
  }

  /** Copy [from, to) to a file of its own. */
  async copyPart(from: number, to: number): Promise<string> {
    const d = this.disk!;
    // Earlier stretches of this request are no longer read.
    if (this.busy <= 1) await this.dropParts();
    const dir = join(d.dir, `part-${++d.seq}`);
    const file = join(dir, `input.${this.ext}`);
    try {
      await this.needDisk(to - from);
      await fs.mkdir(dir, { recursive: true });
      d.parts.push(file);
      await this.copySlices(file, this.sliceAt(from), this.sliceAt(to - 1), from, to, Infinity);
      return file;
    } catch (err) {
      throw diskError(err, this.size);
    }
  }

  async dropParts() {
    const parts = this.disk?.parts.splice(0) ?? [];
    await Promise.all(parts.map((f) => fs.rm(join(f, ".."), { recursive: true, force: true }).catch(() => undefined)));
  }

  async serve(res: ServerResponse, from: number, to: number) {
    let closed = false;
    res.on("close", () => (closed = true));
    let ahead = 1;
    let sent = 0;
    try {
      for (let i = this.sliceAt(from); !closed && i < this.offsets.length && this.offsets[i]! < to; i++) {
        const b = await this.slice(i, ahead);
        if (closed) return;
        // Seeks read a little; a steady read earns larger fetches.
        if (sent > 128 * 1024) {
          ahead = FETCH_BYTES;
          if (!this.cache.has(i + 4)) this.prefetch(i + 1 + this.cachedRun(i + 1));
        }
        const o = this.offsets[i]!;
        const part = b.subarray(Math.max(0, from - o), Math.min(b.length, to - o));
        sent += part.length;
        if (!res.write(part)) {
          await new Promise<void>((r) => {
            const done = () => {
              res.off("drain", done);
              res.off("close", done);
              r();
            };
            res.on("drain", done);
            res.on("close", done);
          });
        }
      }
      if (!closed) res.end();
    } catch (err) {
      this.failure = err;
      res.destroy();
    }
  }

  private cachedRun(i: number) {
    let n = 0;
    while (this.cache.has(i + n)) n++;
    return n;
  }

  async openIndex() {
    if (this.indexed) return;
    const rows = await sql<{ payload: string }>(`select payload from audio_stage_results where sub = $1 and upload_id = $2 and result_key = $3`, [this.sub, this.id, INDEX_KEY]);
    if (rows[0]) {
      this.index = JSON.parse(rows[0].payload) as FrameIndex;
      this.savedAt = this.index.at;
    } else {
      this.index = await openFrameIndex(this.read, this.size);
    }
    this.indexed = true;
  }

  async saveIndex() {
    if (!this.index || this.index.at === this.savedAt) return;
    this.savedAt = this.index.at;
    await sql(
      `insert into audio_stage_results (sub, upload_id, result_key, payload)
       select $1::text, $2::text, $3::text, $4::text where exists (select 1 from audio_stage_uploads where sub = $1 and upload_id = $2)
       on conflict (sub, upload_id, result_key) do update set payload = excluded.payload`,
      [this.sub, this.id, INDEX_KEY, JSON.stringify(this.index)],
    );
  }
}

function diskError(err: unknown, size: number): unknown {
  if (err instanceof DiarizeError) return err;
  const code = (err as NodeJS.ErrnoException)?.code;
  return code && ["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "EFBIG", "EMFILE"].includes(code) ? noDisk(size) : err;
}

function handle(req: IncomingMessage, res: ServerResponse) {
  const m = req.url?.match(/^\/([0-9a-f]{32})\/(\d+)\/input\.\w+$/);
  if (m && hub.probe && m[1] === hub.probe) {
    const wav = probeWav();
    res.writeHead(200, { "content-type": "audio/wav", "content-length": wav.length }).end(wav);
    return;
  }
  const src = m && hub.sources.get(m[1]!);
  if (!m || !src || (req.method !== "GET" && req.method !== "HEAD")) {
    res.writeHead(404).end();
    return;
  }
  src.hits++;
  const base = Number(m[2]);
  const size = src.size - base;
  const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
  const a = range ? Number(range[1]) : 0;
  const b = range?.[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
  if (!(a >= 0 && a <= b)) {
    res.writeHead(416, { "content-range": `bytes */${size}` }).end();
    return;
  }
  res.writeHead(range ? 206 : 200, {
    "content-type": "application/octet-stream",
    "accept-ranges": "bytes",
    "content-length": b - a + 1,
    ...(range ? { "content-range": `bytes ${a}-${b}/${size}` } : {}),
  });
  if (req.method === "HEAD") res.end();
  else void src.serve(res, base + a, base + b + 1);
}

function port(): Promise<number> {
  hub.server ??= new Promise<number>((resolve, reject) => {
    const server: Server = createServer(handle);
    server.once("error", (err) => {
      hub.server = null as unknown as Promise<number>;
      reject(err);
    });
    server.listen(0, "127.0.0.1", () => {
      server.unref();
      resolve((server.address() as AddressInfo).port);
    });
  });
  return hub.server;
}

export async function dropStagedSource(key: string): Promise<void> {
  const s = hub.byKey.get(key);
  if (!s || s.busy) return;
  hub.byKey.delete(key);
  hub.sources.delete(s.token);
  if (s.disk) await fs.rm(s.disk.dir, { recursive: true, force: true }).catch(() => undefined);
}

async function extend(s: StagedSource, sec: number, deadline = Infinity): Promise<boolean> {
  const idx = s.index;
  if (!idx) return true;
  const scan = s.scanning.then(() => extendFrameIndex(s.read, s.size, idx, sec, deadline));
  s.scanning = scan.catch(() => undefined);
  await scan;
  return idx.done || Boolean(idx.broken) || idx.sample >= sec * idx.rate + idx.delay;
}

export type StagedInput = {
  /** Address to hand to ffmpeg. */
  path: string;
  /** Make sure moments up to `sec` can be reached quickly. False when `deadline` came first. */
  reach: (sec: number, deadline?: number) => Promise<boolean>;
  /** Get ready to read from `sec` on, copying to disk where needed. False when `deadline` came first. */
  prepare: (sec: number, deadline?: number) => Promise<boolean>;
  /** Length of a raw stream whose head alone was probed, or null. */
  guessSec: () => number | null;
  /** Bytes of the whole frames of an MP3 between two moments, or null. "wait" when `deadline` came first. */
  mp3Frames: (fromSec: number, toSec: number | null, deadline?: number) => Promise<{ at: number; end: number } | "wait" | null>;
};

/** Run `fn` with ffmpeg reading the uploaded slices in place. */
export async function withStagedSource<T>(
  o: { sub: string; id: string; ext: string; layout: () => Promise<{ offsets: number[]; size: number }> },
  fn: (input: StagedInput) => Promise<T>,
): Promise<T> {
  const key = `${o.sub}/${o.id}`;
  for (const [k, s] of hub.byKey) if (k !== key && (Date.now() - s.used > IDLE_MS || hub.byKey.size > 2)) void dropStagedSource(k);
  let src = hub.byKey.get(key);
  if (!src) {
    const [{ offsets, size }, p] = await Promise.all([o.layout(), loopbackWorks().then((ok) => (ok ? port() : 0))]);
    const ext = /^\w{1,8}$/.test(o.ext) ? o.ext : "bin";
    const dir = p ? "" : await fs.mkdtemp(join(tmpdir(), "interlocuteurs-norm-")).catch((err) => {
      throw diskError(err, size);
    });
    src = hub.byKey.get(key);
    if (src && dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    if (!src) {
      src = new StagedSource(key, o.sub, o.id, offsets, size, ext);
      if (p) src.url = `http://127.0.0.1:${p}/${src.token}/0/input.${ext}`;
      else {
        src.url = `staged://${src.token}/input.${ext}`;
        src.disk = { dir, whole: join(dir, `input.${ext}`), copied: 0, copying: null, parts: [], seq: 0 };
      }
      hub.byKey.set(key, src);
      hub.sources.set(src.token, src);
    }
  }
  const s = src;
  s.busy++;
  s.failure = null;
  const hits = s.hits;
  try {
    await s.openIndex();
    const reach = (sec: number, deadline = Infinity) => extend(s, sec, deadline);
    const out = await fn({
      path: s.url,
      reach,
      prepare: async (sec, deadline = Infinity) => {
        if (!(await reach(sec, deadline))) return false;
        return !s.disk || (s.index && !s.index.broken) ? true : s.copyWhole(deadline);
      },
      guessSec: () => {
        const idx = s.index;
        if (!s.disk || !idx || idx.done || idx.broken) return null;
        const scanned = idx.at - idx.points[1]!;
        return scanned > 0 ? (idx.sample / idx.rate) * ((s.size - idx.points[1]!) / scanned) : null;
      },
      mp3Frames: async (fromSec, toSec, deadline) => {
        const idx = s.index;
        if (idx?.kind !== "mp3") return null;
        if (!(await reach(toSec == null ? Infinity : toSec + 1, deadline))) return "wait";
        if (idx.broken) return null;
        const at = await frameAt(s.read, s.size, idx, fromSec);
        const end = toSec == null ? idx.at : await frameAt(s.read, s.size, idx, toSec);
        return end > at ? { at, end } : null;
      },
    });
    // ffmpeg takes a failed read for the end of the file.
    if (s.failure) throw s.failure;
    await s.saveIndex();
    return out;
  } catch (err) {
    if (s.failure) throw s.failure;
    await s.saveIndex().catch(() => undefined);
    // ffmpeg failed without reaching the server: the host may have closed the way since the check.
    if (!s.disk && s.hits === hits && err instanceof DiarizeError && (err.status === 422 || err.retryable) && hub.check) {
      const ok = checkLoopback();
      hub.checked = { ok, at: Date.now() };
      if (!(await ok)) {
        hub.byKey.delete(key);
        hub.sources.delete(s.token);
        throw new DiarizeError("Lecture du fichier interrompue sur le serveur. Nouvel essai dans un instant.", 503, true);
      }
    }
    throw err;
  } finally {
    s.busy--;
    if (s.disk && !s.busy) await s.dropParts();
    const used = (s.used = Date.now());
    setTimeout(() => {
      if (hub.byKey.get(key)?.used === used) void dropStagedSource(key);
    }, IDLE_MS).unref();
  }
}

const STAGED = /^(http:\/\/127\.0\.0\.1:\d+)\/([0-9a-f]{32})\/0\/(input\.\w+)$/;

const ON_DISK = /^staged:\/\/([0-9a-f]{32})\/input\.\w+$/;

export const isStagedInput = (path: string) => ON_DISK.test(path) || /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/\d+\/input\.\w+$/.test(path);

/**
 * Input arguments that open `path` at `seekSec` for `lenSec` seconds
 * (Infinity: to the end; 0: only to learn the format).
 */
export async function stagedInput(path: string, seekSec: number, lenSec: number, decode = false): Promise<string[]> {
  const m = path.match(ON_DISK);
  if (!m) return stagedInputArgs(path, seekSec, decode);
  const s = hub.sources.get(m[1]!);
  if (!s?.disk) throw gone();
  const open = (file: string, seek: number, after: boolean) => {
    const ss = seek > 0 ? ["-ss", seek.toFixed(4)] : [];
    const i = ["-i", file];
    return ["-protocol_whitelist", "file", "-format_whitelist", MEDIA_DEMUXERS, ...(after ? [...i, ...ss] : [...ss, ...i])];
  };
  const idx = s.index;
  if (idx && !idx.broken) {
    const end = seekSec + lenSec + TAIL_SEC;
    await extend(s, lenSec > 0 ? end : seekSec + 10);
    if (!idx.broken) {
      const p = seekPoint(idx, seekSec - LEAD_SEC);
      const from = p ? p.at : 0;
      let to = lenSec > 0 ? await frameAt(s.read, s.size, idx, end) : Math.min(s.size, idx.points[1]! + PROBE_BYTES);
      if (idx.done && to >= idx.at) to = s.size;
      const file = await s.copyPart(from, Math.max(to, Math.min(s.size, from + 64 * 1024)));
      return open(file, p ? seekSec - p.sec : seekSec, Boolean(p) && decode);
    }
  }
  await s.copyWhole(Infinity);
  return open(s.disk.whole, seekSec, false);
}

/**
 * Input arguments that open `path` at `seekSec`. When decoding from an index
 * point the short lead-in is trimmed after decoding, which leaves no gap.
 */
export function stagedInputArgs(path: string, seekSec: number, decode = false): string[] {
  const m = path.match(STAGED)!;
  const idx = hub.sources.get(m[2]!)?.index;
  const p = idx ? seekPoint(idx, seekSec - LEAD_SEC) : null;
  const seek = p ? seekSec - p.sec : seekSec;
  const ss = seek > 0 ? ["-ss", seek.toFixed(4)] : [];
  const open = ["-i", p ? `${m[1]}/${m[2]}/${p.at}/${m[3]}` : path];
  return ["-protocol_whitelist", "http,tcp", "-format_whitelist", MEDIA_DEMUXERS, ...(p && decode ? [...open, ...ss] : [...ss, ...open])];
}

/** Environment for ffmpeg: loopback traffic never goes through a proxy. */
export function stagedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(http|https|all)_proxy$/i.test(k)) delete env[k];
  return env;
}
