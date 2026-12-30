/**
 * Where each moment of a raw MP3 or AAC (ADTS) stream sits in the file.
 * These streams carry no index, so ffmpeg reads them from the start to reach
 * any later moment. With this index it starts a little before that moment.
 */

export type FrameKind = "mp3" | "aac";

export type FrameIndex = {
  kind: FrameKind;
  rate: number;
  /** Flat [sample, byte] pairs, one every few seconds. */
  points: number[];
  /** Next frame to scan. */
  at: number;
  sample: number;
  /** Samples ffmpeg drops at the start of the stream. */
  delay: number;
  /** The scan reached the end of the stream. */
  done: boolean;
  /** The stream stopped making sense; later moments are left to ffmpeg. */
  broken?: boolean;
};

export type ReadRange = (start: number, end: number) => Promise<Uint8Array>;

const latin1 = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

type Frame = { len: number; samples: number; rate: number };

const MP3_RATES = [44100, 48000, 32000];
const V1 = [[], [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448], [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384], [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]];
const V2 = [[], [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256], [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]];
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function mp3Frame(b: Uint8Array, o: number): Frame | null {
  if (o + 4 > b.length || b[o] !== 0xff || (b[o + 1]! & 0xe0) !== 0xe0) return null;
  const version = (b[o + 1]! >> 3) & 3;
  const layer = 4 - ((b[o + 1]! >> 1) & 3);
  const bi = b[o + 2]! >> 4;
  const ri = (b[o + 2]! >> 2) & 3;
  if (version === 1 || layer === 4 || bi === 0 || bi === 15 || ri === 3) return null;
  const rate = MP3_RATES[ri]! / (version === 3 ? 1 : version === 2 ? 2 : 4);
  const kbps = (version === 3 ? V1[layer]! : V2[layer === 1 ? 1 : 2]!)[bi]!;
  const pad = (b[o + 2]! >> 1) & 1;
  const samples = layer === 1 ? 384 : layer === 3 && version !== 3 ? 576 : 1152;
  const len = layer === 1 ? (Math.floor((12000 * kbps) / rate) + pad) * 4 : Math.floor(((samples / 8) * 1000 * kbps) / rate) + pad;
  return len > 4 ? { len, samples, rate } : null;
}

function adtsFrame(b: Uint8Array, o: number): Frame | null {
  if (o + 7 > b.length || b[o] !== 0xff || (b[o + 1]! & 0xf6) !== 0xf0) return null;
  const rate = AAC_RATES[(b[o + 2]! >> 2) & 15];
  const len = ((b[o + 3]! & 3) << 11) | (b[o + 4]! << 3) | (b[o + 5]! >> 5);
  if (!rate || len < 7) return null;
  return { len, samples: 1024 * ((b[o + 6]! & 3) + 1), rate };
}

const frameOf = (kind: FrameKind) => (kind === "mp3" ? mp3Frame : adtsFrame);

function id3Size(b: Uint8Array, o: number): number {
  if (o + 10 > b.length || latin1(b, o, o + 3) !== "ID3") return 0;
  const n = ((b[o + 6]! & 127) << 21) | ((b[o + 7]! & 127) << 14) | ((b[o + 8]! & 127) << 7) | (b[o + 9]! & 127);
  return 10 + n + (b[o + 5]! & 0x10 ? 10 : 0);
}

/** First offset from `o` where several frames of one rate follow each other. */
function sync(kind: FrameKind, b: Uint8Array, o: number, rate = 0): number {
  const parse = frameOf(kind);
  for (let i = o; i + 8 < b.length; i++) {
    if (b[i] !== 0xff) continue;
    const f = parse(b, i);
    if (!f || (rate && f.rate !== rate)) continue;
    let p = i + f.len;
    let n = 1;
    while (n < 4) {
      const g = parse(b, p);
      if (!g || g.rate !== f.rate) break;
      p += g.len;
      n++;
    }
    if (n === 4) return i;
  }
  return -1;
}

const SCAN_BYTES = 2 * 1024 * 1024;
const POINT_SEC = 5;

/** Start an index, or null when the file is not a raw MP3 or AAC stream. */
export async function openFrameIndex(read: ReadRange, size: number): Promise<FrameIndex | null> {
  let at = 0;
  for (let i = 0; i < 4; i++) {
    const skip = id3Size(await read(at, at + 10), 0);
    if (!skip) break;
    at += skip;
  }
  if (at >= size) return null;
  const b = await read(at, at + 256 * 1024);
  let kind: FrameKind;
  if (adtsFrame(b, 0)) kind = "aac";
  else if (mp3Frame(b, 0)) kind = "mp3";
  else {
    // Only a file that opened with a tag may have junk before its first frame.
    if (!at || /^(fLaC|OggS|RIFF|FORM)/.test(latin1(b, 0, 4))) return null;
    kind = "mp3";
  }
  const first = sync(kind, b, 0);
  if (first < 0 || first > 64 * 1024) return null;
  const f = frameOf(kind)(b, first)!;
  let start = at + first;
  let delay = 0;
  if (kind === "mp3") {
    const head = latin1(b, first, first + f.len);
    const tag = head.search(/Xing|Info|VBRI/);
    if (tag > 0 && tag < 48) {
      start += f.len;
      const lame = head.slice(tag).search(/LAME|Lavf|Lavc|L3\.9|GOGO/);
      const d = first + tag + lame + 21;
      if (lame > 0 && d + 1 < b.length) delay = ((b[d]! << 4) | (b[d + 1]! >> 4)) + 529;
    }
  }
  return { kind, rate: f.rate, points: [0, start], at: start, sample: 0, delay, done: false };
}

/** Walk frames from `at` until `stop` says so. Returns where the walk ended. */
async function walk(
  read: ReadRange,
  size: number,
  idx: FrameIndex,
  at: number,
  sample: number,
  stop: (at: number, sample: number) => boolean,
): Promise<{ at: number; sample: number; end: "stop" | "eof" | "broken" }> {
  const parse = frameOf(idx.kind);
  let base = at;
  let b: Uint8Array = new Uint8Array(0);
  for (;;) {
    if (stop(at, sample)) return { at, sample, end: "stop" };
    if (at + 8 > size) return { at, sample, end: "eof" };
    if (at - base + 16 * 1024 > b.length && base + b.length < size) {
      base = at;
      b = await read(at, at + SCAN_BYTES);
    }
    const f = parse(b, at - base);
    if (f && f.rate === idx.rate) {
      if (at + f.len > size) return { at, sample, end: "eof" };
      at += f.len;
      sample += f.samples;
      continue;
    }
    // A tag or some damage between frames.
    base = at;
    b = await read(at, at + 512 * 1024);
    const skip = id3Size(b, 0);
    if (skip) {
      at += skip;
      b = new Uint8Array(0);
      base = at;
      continue;
    }
    const next = sync(idx.kind, b, 1, idx.rate);
    if (next < 0) return { at, sample, end: size - at <= b.length ? "eof" : "broken" };
    at += next;
  }
}

/** Extend the index up to `untilSec`, or until the clock passes `deadline`. */
export async function extendFrameIndex(read: ReadRange, size: number, idx: FrameIndex, untilSec: number, deadline = Infinity): Promise<void> {
  if (idx.done || idx.broken) return;
  const until = untilSec * idx.rate + idx.delay;
  const gap = POINT_SEC * idx.rate;
  let last = idx.points[idx.points.length - 2]!;
  let n = 0;
  const r = await walk(read, size, idx, idx.at, idx.sample, (at, sample) => {
    if (sample - last >= gap) {
      idx.points.push(sample, at);
      last = sample;
    }
    return sample >= until || (++n % 512 === 0 && Date.now() > deadline);
  });
  idx.at = r.at;
  idx.sample = r.sample;
  if (r.end === "eof") idx.done = true;
  if (r.end === "broken") idx.broken = true;
}

/**
 * Extend the index through the first `have` bytes of a file of `size` bytes.
 * Returns false when more of the file is needed to reach `untilSec`.
 */
export async function extendPartialIndex(read: ReadRange, size: number, have: number, idx: FrameIndex, untilSec: number): Promise<boolean> {
  if (have >= size) {
    await extendFrameIndex(read, size, idx, untilSec);
    return true;
  }
  if (idx.done || idx.broken) return true;
  const until = untilSec * idx.rate + idx.delay;
  const gap = POINT_SEC * idx.rate;
  let last = idx.points[idx.points.length - 2]!;
  // Stop well before the end of what is held, so that it is never taken for the end of the stream.
  const edge = have - 1024 * 1024;
  const r = await walk(read, have, idx, idx.at, idx.sample, (at, sample) => {
    if (sample - last >= gap) {
      idx.points.push(sample, at);
      last = sample;
    }
    return sample >= until || at >= edge;
  });
  idx.at = r.at;
  idx.sample = r.sample;
  if (r.end === "broken") idx.broken = true;
  return r.sample >= until || Boolean(idx.broken);
}

/** Forget the points before the one that serves `sec`. */
export function trimFrameIndex(idx: FrameIndex, sec: number): void {
  const p = pointBefore(idx, sec * idx.rate + idx.delay);
  const i = idx.points.findIndex((v, k) => k % 2 === 0 && v === p.sample);
  if (i > 0) idx.points = idx.points.slice(i);
}

function pointBefore(idx: FrameIndex, sample: number): { sample: number; at: number } {
  let lo = 0;
  let hi = idx.points.length / 2 - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (idx.points[mid * 2]! <= sample) lo = mid;
    else hi = mid - 1;
  }
  return { sample: idx.points[lo * 2]!, at: idx.points[lo * 2 + 1]! };
}

/** An index point at or before `sec`, with the time ffmpeg gives that frame. */
export function seekPoint(idx: FrameIndex, sec: number): { at: number; sec: number } | null {
  if (sec <= 0) return null;
  const p = pointBefore(idx, sec * idx.rate + idx.delay);
  return p.sample > 0 ? { at: p.at, sec: (p.sample - idx.delay) / idx.rate } : null;
}

/** Byte offset of the first frame starting at or after `sec`. */
export async function frameAt(read: ReadRange, size: number, idx: FrameIndex, sec: number): Promise<number> {
  const want = sec * idx.rate + idx.delay;
  const p = pointBefore(idx, want);
  return (await walk(read, size, idx, p.at, p.sample, (_, s) => s >= want)).at;
}
