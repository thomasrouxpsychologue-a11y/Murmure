/**
 * Large uploads read by ffmpeg straight from the database.
 *
 * A private HTTP server on the loopback interface answers ffmpeg's range
 * requests with just the slices they cover, so a file of any size opens at
 * once on any server instance and never fills the temporary disk.
 */

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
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

type Hub = { server: Promise<number>; sources: Map<string, StagedSource>; byKey: Map<string, StagedSource>; copyLimit?: number };
const hub: Hub = ((globalThis as { stagedHub?: Hub }).stagedHub ??= { server: null as unknown as Promise<number>, sources: new Map(), byKey: new Map() });

/** Whether a file of this size is read in place. */
export function readsInPlace(size: number): boolean {
  return size > (hub.copyLimit ?? WHOLE_COPY_BYTES);
}

/** Lets audits exercise this path on small files. */
export function setWholeCopyLimit(bytes: number | undefined) {
  hub.copyLimit = bytes;
}

/** Whether this host lets ffmpeg read in place. */
export async function canReadInPlace(size: number): Promise<boolean> {
  if (!readsInPlace(size)) return false;
  try {
    await port();
    return true;
  } catch {
    return false;
  }
}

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

function handle(req: IncomingMessage, res: ServerResponse) {
  const m = req.url?.match(/^\/([0-9a-f]{32})\/(\d+)\/input\.\w+$/);
  const src = m && hub.sources.get(m[1]!);
  if (!m || !src || (req.method !== "GET" && req.method !== "HEAD")) {
    res.writeHead(404).end();
    return;
  }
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

export function dropStagedSource(key: string) {
  const s = hub.byKey.get(key);
  if (!s || s.busy) return;
  hub.byKey.delete(key);
  hub.sources.delete(s.token);
}

export type StagedInput = {
  /** Address to hand to ffmpeg. */
  path: string;
  /** Make sure moments up to `sec` can be reached quickly. False when `deadline` came first. */
  reach: (sec: number, deadline?: number) => Promise<boolean>;
  /** Bytes of the whole frames of an MP3 between two moments, or null. "wait" when `deadline` came first. */
  mp3Frames: (fromSec: number, toSec: number | null, deadline?: number) => Promise<{ at: number; end: number } | "wait" | null>;
};

/** Run `fn` with ffmpeg reading the uploaded slices in place. */
export async function withStagedSource<T>(
  o: { sub: string; id: string; ext: string; layout: () => Promise<{ offsets: number[]; size: number }> },
  fn: (input: StagedInput) => Promise<T>,
): Promise<T> {
  const key = `${o.sub}/${o.id}`;
  for (const [k, s] of hub.byKey) if (k !== key && (Date.now() - s.used > IDLE_MS || hub.byKey.size > 2)) dropStagedSource(k);
  let src = hub.byKey.get(key);
  if (!src) {
    const [{ offsets, size }, p] = await Promise.all([o.layout(), port()]);
    src = hub.byKey.get(key);
    if (!src) {
      src = new StagedSource(key, o.sub, o.id, offsets, size, o.ext);
      src.url = `http://127.0.0.1:${p}/${src.token}/0/input.${/^\w{1,8}$/.test(o.ext) ? o.ext : "bin"}`;
      hub.byKey.set(key, src);
      hub.sources.set(src.token, src);
    }
  }
  const s = src;
  s.busy++;
  s.failure = null;
  try {
    await s.openIndex();
    const reach = async (sec: number, deadline = Infinity) => {
      const idx = s.index;
      if (!idx) return true;
      const scan = s.scanning.then(() => extendFrameIndex(s.read, s.size, idx, sec, deadline));
      s.scanning = scan.catch(() => undefined);
      await scan;
      return idx.done || Boolean(idx.broken) || idx.sample >= sec * idx.rate + idx.delay;
    };
    const out = await fn({
      path: s.url,
      reach,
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
    throw err;
  } finally {
    s.busy--;
    const used = (s.used = Date.now());
    setTimeout(() => {
      if (hub.byKey.get(key)?.used === used) dropStagedSource(key);
    }, IDLE_MS).unref();
  }
}

const STAGED = /^(http:\/\/127\.0\.0\.1:\d+)\/([0-9a-f]{32})\/0\/(input\.\w+)$/;

export const isStagedInput = (path: string) => /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/\d+\/input\.\w+$/.test(path);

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
