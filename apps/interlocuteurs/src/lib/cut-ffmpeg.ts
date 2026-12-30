/** ffmpeg probing, waveform peaks and cutting for /decoupe. */

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CUT_MAX_OUTPUT_BYTES, type CutTarget } from "./cut-plan";
import { DiarizeError } from "./diarize-error";
import { resolveFfmpegBin } from "./ffmpeg-normalize";
import { isStagedInput, MEDIA_DEMUXERS, stagedEnv, stagedInput } from "./staged-source";

export const PEAK_RATE = 8000;

export type Probe = {
  container: string;
  codec: string;
  rate: number;
  channels: number;
  /** Bits per sample for PCM and lossless codecs. */
  bits: number;
  kbps: number;
  /** Duration claimed by the header, often wrong or absent. */
  guessSec: number | null;
};

export const slowError = () => new DiarizeError("Traitement audio trop long. Nouvel essai dans un instant.", 503, true, "slow");

async function bin(): Promise<string> {
  const b = await resolveFfmpegBin();
  if (!b) throw new DiarizeError("ffmpeg indisponible sur le serveur — découpe impossible.", 503, false);
  return b;
}

type Run = { code: number; stderr: string };

async function run(args: string[], timeoutMs: number, sink?: (c: Buffer) => void, level = "error"): Promise<Run> {
  const b = await bin();
  if (timeoutMs < 300) throw slowError();
  return new Promise((resolve, reject) => {
    const child = spawn(b, ["-hide_banner", "-nostdin", "-loglevel", level, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      ...(args.some(isStagedInput) ? { env: stagedEnv() } : {}),
    });
    let stderr = "";
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (c: Buffer) => sink?.(c));
    child.stderr.on("data", (c: Buffer) => {
      if (stderr.length < 16_000) stderr += c.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new DiarizeError(`ffmpeg indisponible (${err.message}).`, 503, true));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (late) reject(slowError());
      else resolve({ code: code ?? 1, stderr });
    });
  });
}

const input = async (path: string, seekSec = 0, decode = false, lenSec = 0) => isStagedInput(path) ? stagedInput(path, seekSec, lenSec, decode) : [
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  MEDIA_DEMUXERS,
  ...(seekSec > 0 ? ["-ss", seekSec.toFixed(4)] : []),
  "-i",
  path,
];
const AUDIO_ONLY = ["-map", "0:a:0", "-vn", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1"];

const unreadable = () =>
  new DiarizeError("Impossible de lire ce fichier audio. Formats acceptés : MP3, WAV, M4A, AAC, OGG, Opus, FLAC, WEBM, AIFF…", 422);

function channelsOf(layout: string): number {
  if (layout === "mono") return 1;
  if (layout === "stereo") return 2;
  const n = layout.match(/^(\d+) channels/);
  if (n) return Number(n[1]);
  const s = layout.match(/^(\d)\.(\d)/);
  if (s) return Number(s[1]) + Number(s[2]);
  return layout === "quad" ? 4 : 2;
}

export function parseProbe(stderr: string): Probe | null {
  const container = stderr.match(/Input #0, (.+?), from '/)?.[1];
  const stream = stderr.match(/Stream #0:\d+.*?: Audio: ([\w]+)[^\n]*?, (\d+) Hz, ([^,\n]+)(?:, ([^,\n]+))?([^\n]*)/);
  if (!container || !stream) return null;
  const [, codec, rate, layout, fmt = "", rest = ""] = stream;
  const d = stderr.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  const kbps = Number(rest.match(/(\d+) kb\/s/)?.[1] ?? stderr.match(/bitrate: (\d+) kb\/s/)?.[1] ?? 0);
  const declared = fmt.match(/\((\d+) bit\)/)?.[1] ?? codec!.match(/^pcm_[suf](\d+)/)?.[1];
  const bits = declared ? Number(declared) : /s32|flt/.test(fmt) ? 32 : /dbl|s64/.test(fmt) ? 64 : /u8/.test(fmt) ? 8 : 16;
  return {
    container: container.split(",")[0]!,
    codec: codec!,
    rate: Number(rate),
    channels: channelsOf(layout!.trim()),
    bits,
    kbps,
    guessSec: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null,
  };
}

export async function probeFile(path: string, timeoutMs: number): Promise<Probe> {
  const { stderr } = await run(await input(path), timeoutMs, undefined, "info");
  const p = parseProbe(stderr);
  if (!p || !(p.rate > 0)) throw unreadable();
  return p;
}

/** Decode a window to s16le PCM. */
export async function decodePcm(
  path: string,
  startSec: number,
  lenSec: number,
  rate: number,
  channels: number,
  timeoutMs: number,
  sink: (c: Buffer) => void,
  codec = "pcm_s16le",
): Promise<void> {
  const fmt = codec.replace("pcm_", "");
  const { code, stderr } = await run(
    [...(await input(path, startSec, true, lenSec)), ...AUDIO_ONLY, "-t", lenSec.toFixed(5), "-ac", String(channels), "-ar", String(rate), "-c:a", codec, "-f", fmt, "pipe:1"],
    timeoutMs,
    sink,
  );
  if (code !== 0) {
    console.warn("decoupe decode failed", stderr.slice(0, 300));
    throw unreadable();
  }
}

/** Loudest sample of each bucket, one byte each on a square-root scale. */
export class PeakMeter {
  private peaks: number[] = [];
  private max = 0;
  private fill = 0;
  private carry = -1;
  samples = 0;
  constructor(private readonly bucket: number, private readonly limit: number) {}

  push(c: Buffer) {
    let i = 0;
    const add = (v: number) => {
      this.samples++;
      if (this.samples > this.limit) return;
      const a = v < 0 ? -v : v;
      if (a > this.max) this.max = a;
      if (++this.fill === this.bucket) this.close();
    };
    if (this.carry >= 0 && c.length) {
      add(((c[0]! << 8) | this.carry) << 16 >> 16);
      this.carry = -1;
      i = 1;
    }
    for (; i + 1 < c.length; i += 2) add(c.readInt16LE(i));
    if (i < c.length) this.carry = c[i]!;
  }

  private close() {
    this.peaks.push(Math.min(255, Math.round(Math.sqrt(this.max / 32768) * 255)));
    this.max = 0;
    this.fill = 0;
  }

  finish(): Buffer {
    if (this.fill) this.close();
    return Buffer.from(this.peaks);
  }
}

/* ---------- Output plans ---------- */

export type OutputPlan =
  | { kind: "copy"; ext: string; mime: string; mux: string; label: string }
  /** The same stream copied a window at a time, for pieces too large for one pass. */
  | { kind: "frames"; ext: string; mime: string; mux: "mp3" | "adts" | "flac"; label: string; note?: string }
  | { kind: "lossless"; ext: string; mime: string; mux: string; codec: string; label: string }
  | { kind: "pcm"; ext: "wav"; mime: "audio/wav"; rate: number; channels: number; bits: number; float: boolean; label: string; note?: string }
  | { kind: "mp3"; ext: "mp3"; mime: "audio/mpeg"; rate: number; channels: number; kbps: number; label: string; note?: string }
  | { kind: "adpcm"; ext: "wav"; mime: "audio/wav"; label: string };

const MIME: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  "3gp": "audio/3gpp",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  webm: "audio/webm",
  flac: "audio/flac",
  wav: "audio/wav",
  aiff: "audio/aiff",
  caf: "audio/x-caf",
  wma: "audio/x-ms-wma",
};

const copy = (ext: string, mux: string): OutputPlan => ({ kind: "copy", ext, mime: MIME[ext]!, mux, label: ext.toUpperCase() });
const lossless = (ext: string, mux: string, codec: string, label = ext.toUpperCase()): OutputPlan => ({
  kind: "lossless",
  ext,
  mime: MIME[ext]!,
  mux,
  codec,
  label,
});

const WAV_PCM = /^pcm_(u8|s16le|s24le|s32le|f32le)$/;

/** Room for the whole export this piece belongs to. */
export type Fit = { seconds: number; bytes: number };

function pcmPlan(rate: number, channels: number, bits: number, float: boolean, seconds: number, fit?: Fit): OutputPlan {
  const span = Math.max(seconds, fit?.seconds ?? 0);
  const room = Math.min(CUT_MAX_OUTPUT_BYTES, ((fit?.bytes ?? Infinity) * seconds) / span);
  const size = (r: number, c: number, b: number) => seconds * r * c * (b / 8);
  const plan = (r: number, c: number, b: number, f: boolean, note?: string): OutputPlan => ({
    kind: "pcm", ext: "wav", mime: "audio/wav", rate: r, channels: c, bits: b, float: f, label: "WAV", ...(note ? { note } : {}),
  });
  if (size(rate, channels, bits) <= room) return plan(rate, channels, bits, float);
  const c = Math.min(2, channels);
  const options: [number, number][] = [[Math.min(rate, 48000), c], [Math.min(rate, 44100), 1], [32000, 1], [24000, 1], [22050, 1], [16000, 1], [12000, 1], [11025, 1], [8000, 1]];
  const [r, ch] = options.find(([r, ch]) => r <= Math.max(rate, 8000) && size(r, ch, 16) <= room) ?? [8000, 1];
  return plan(r, ch, 16, false, `WAV réduit à ${String(r / 1000).replace(".", ",")} kHz ${ch === 1 ? "mono" : "stéréo"} pour limiter la taille du fichier.`);
}

const MP3_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

export function mp3Plan(p: Probe, fit?: Fit): OutputPlan {
  let rate = MP3_RATES.find((r) => r >= p.rate) ?? 48000;
  let channels = Math.min(2, Math.max(1, p.channels));
  const lossless = /^(pcm_|flac|alac|wavpack|ape|tta)/.test(p.codec);
  const want = lossless || !p.kbps ? (channels === 1 ? 128 : 192) : Math.max(channels === 1 ? 64 : 96, Math.min(256, p.kbps));
  const allowed = rate >= 32000 ? [64, 96, 128, 160, 192, 256] : rate >= 16000 ? [48, 64, 96, 128] : [32, 48, 64];
  let kbps = allowed.find((k) => k >= want) ?? allowed[allowed.length - 1]!;
  const most = fit ? (fit.bytes * 8 * 0.98) / (fit.seconds * 1000) : Infinity;
  if (kbps <= most) return { kind: "mp3", ext: "mp3", mime: "audio/mpeg", rate, channels, kbps, label: "MP3" };
  if (most < allowed[0]!) {
    rate = Math.min(rate, most >= 48 ? 24000 : 12000);
    kbps = [128, 96, 64, 48, 32].find((k) => k <= most && (rate >= 16000 || k <= 64)) ?? 32;
  } else kbps = [...allowed].reverse().find((k) => k <= most)!;
  if (kbps < 96) channels = 1;
  return { kind: "mp3", ext: "mp3", mime: "audio/mpeg", rate, channels, kbps, label: "MP3", note: `MP3 réduit à ${kbps} kbit/s pour limiter la taille de l’export.` };
}

/** A copy of the source stream that can be built in windows, or null. */
export function framesPlan(p: Probe): OutputPlan | null {
  if (p.codec === "mp3" && (p.container === "mp3" || p.container === "mov")) return { kind: "frames", ext: "mp3", mime: "audio/mpeg", mux: "mp3", label: "MP3" };
  if (p.codec === "flac" && p.container === "flac") return { kind: "frames", ext: "flac", mime: "audio/flac", mux: "flac", label: "FLAC" };
  if (p.codec === "aac" && (p.container === "mov" || p.container === "aac")) {
    return { kind: "frames", ext: "aac", mime: "audio/aac", mux: "adts", label: "AAC", note: "Morceau volumineux : le son AAC d’origine est exporté tel quel dans un fichier .aac." };
  }
  return null;
}

/** What replaces a one-pass cut that is too large or too slow. */
export function windowedPlan(plan: OutputPlan, p: Probe, fit: Fit): OutputPlan {
  const frames = framesPlan(p);
  if (frames) return frames;
  if (/^(pcm_|flac|alac|wavpack|ape|tta)/.test(p.codec)) {
    const w = pcmPlan(Math.min(p.rate, 48000), Math.min(2, p.channels), 16, false, fit.seconds, fit);
    if (w.kind === "pcm" && !w.note) return { ...w, note: `Morceau volumineux : le format ${plan.label} est remplacé par du WAV.` };
  }
  const mp3 = mp3Plan(p, fit);
  return mp3.kind === "mp3" ? { ...mp3, note: `Le format ${plan.label} n’a pas pu être conservé : export en MP3.` } : mp3;
}

/** How to keep the source format, or null when it cannot be kept. */
export function originalPlan(p: Probe, name: string, seconds: number, fit?: Fit, careful = false): OutputPlan | null {
  const named = name.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase() ?? "";
  const { container: c, codec } = p;
  // Long lossless pieces are copied frame by frame so one request stays short.
  const heavy = careful || seconds * p.rate * p.channels > 44_100 * 2 * 240;
  if (c === "mp3" && codec === "mp3") return copy("mp3", "mp3");
  // Raw AAC streams carry no reliable length, so the same stream goes into an M4A.
  if (c === "aac" && codec === "aac") return { ...copy("m4a", "ipod"), label: "M4A (AAC)" };
  if (c === "mov") {
    if (codec === "aac") return named === "mp4" ? copy("mp4", "mp4") : copy("m4a", "ipod");
    if (codec === "alac") return heavy ? { ...copy("m4a", "ipod"), label: "M4A (ALAC)" } : lossless("m4a", "ipod", "alac", "M4A (ALAC)");
    if (codec === "mp3") return copy("mp3", "mp3");
    return null;
  }
  if (c === "ogg") {
    if (codec === "vorbis") return copy("ogg", "ogg");
    if (codec === "opus") return copy(named === "ogg" || named === "oga" ? "ogg" : "opus", "opus");
    return null;
  }
  if (c === "matroska" && (codec === "opus" || codec === "vorbis")) return copy("webm", "webm");
  if (c === "flac" && codec === "flac") return heavy ? copy("flac", "flac") : lossless("flac", "flac", "flac");
  if (c === "asf" && /^wmav[12]$/.test(codec)) return copy("wma", "asf");
  if (c === "wav") {
    if (WAV_PCM.test(codec) && p.channels <= 8) return pcmPlan(p.rate, p.channels, p.bits, codec === "pcm_f32le", seconds, fit);
    return pcmPlan(Math.min(p.rate, 48000), Math.min(2, p.channels), 16, false, seconds, fit);
  }
  if (c === "aiff" && /^pcm_s(16|24|32)be$/.test(codec)) return lossless("aiff", "aiff", codec);
  if (c === "caf" && /^pcm_(s16|s24|s32|f32)[lb]e$/.test(codec)) return lossless("caf", "caf", codec);
  return null;
}

export function planFor(target: CutTarget, p: Probe, name: string, seconds: number, fit?: Fit, careful = false): OutputPlan {
  if (target === "import") return { kind: "adpcm", ext: "wav", mime: "audio/wav", label: "WAV" };
  const room = { seconds: Math.max(seconds, fit?.seconds ?? 0), bytes: fit?.bytes ?? Infinity };
  const own = { seconds, bytes: Math.min(CUT_MAX_OUTPUT_BYTES, (room.bytes * seconds) / room.seconds) };
  const plan = wantedPlan(target, p, name, seconds, own, careful);
  // Many hours of WAV outgrow a phone even at the lowest rate.
  if (plan.kind === "pcm" && plan.note && ((seconds * plan.rate * plan.channels * plan.bits) / 8) > own.bytes) {
    const mp3 = mp3Plan(p, own);
    return mp3.kind === "mp3" ? { ...mp3, note: `Export trop long pour du WAV sur cet appareil : converti en MP3 ${mp3.kbps} kbit/s.` } : mp3;
  }
  return plan;
}

function wantedPlan(target: CutTarget, p: Probe, name: string, seconds: number, own: Fit, careful: boolean): OutputPlan {
  if (target === "wav") {
    const o = originalPlan(p, name, seconds, own);
    return o?.kind === "pcm" ? o : pcmPlan(Math.min(p.rate, 48000), Math.min(2, p.channels), 16, false, seconds, own);
  }
  if (target === "original") return originalPlan(p, name, seconds, own, careful) ?? mp3Plan(p, own);
  return p.container === "mp3" && p.codec === "mp3" ? copy("mp3", "mp3") : mp3Plan(p, own);
}

/** Whether a plan keeps the samples of a PCM WAV source as they are. */
export function samePcm(plan: OutputPlan, p: Probe): boolean {
  return plan.kind === "pcm" && p.container === "wav" && WAV_PCM.test(p.codec) && p.codec === pcmCodec(plan.bits, plan.float) && plan.rate === p.rate && plan.channels === p.channels;
}

export function sourceLabel(p: Probe, name: string): string {
  const named = name.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toUpperCase();
  const base: Record<string, string> = { mov: "M4A", matroska: "WEBM", asf: "WMA" };
  if (p.codec === "opus") return "Opus";
  if (p.codec === "alac") return "ALAC";
  return base[p.container] ?? (["mp3", "wav", "ogg", "flac", "aac", "aiff", "caf", "amr"].includes(p.container) ? p.container.toUpperCase() : named ?? p.container.toUpperCase());
}

export function playMime(p: Probe): string {
  switch (p.container) {
    case "mp3": return "audio/mpeg";
    case "wav": return WAV_PCM.test(p.codec) ? "audio/wav" : "";
    case "aac": return "audio/aac";
    case "mov": return p.codec === "aac" ? 'audio/mp4; codecs="mp4a.40.2"' : p.codec === "alac" ? 'audio/mp4; codecs="alac"' : "";
    case "ogg": return p.codec === "opus" || p.codec === "vorbis" ? `audio/ogg; codecs="${p.codec}"` : "";
    case "matroska": return p.codec === "opus" || p.codec === "vorbis" ? `audio/webm; codecs="${p.codec}"` : "";
    case "flac": return "audio/flac";
    default: return "";
  }
}

/* ---------- Cutting ---------- */

let seq = 0;
async function withOut<T>(path: string, ext: string, fn: (out: string) => Promise<T>): Promise<T> {
  const out = join(isStagedInput(path) ? tmpdir() : dirname(path), `interlocuteurs-out-${process.pid}-${++seq}.${ext}`);
  try {
    return await fn(out);
  } finally {
    await fs.rm(out, { force: true }).catch(() => undefined);
  }
}

export const pcmCodec = (bits: number, float: boolean) => (float ? "pcm_f32le" : bits === 8 ? "pcm_u8" : `pcm_s${bits}le`);

export function wavHeader(dataBytes: number, rate: number, channels: number, bits: number, float: boolean): Buffer {
  const h = Buffer.alloc(44);
  const align = (channels * bits) / 8;
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(float ? 3 : 1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * align, 28);
  h.writeUInt16LE(align, 32);
  h.writeUInt16LE(bits, 34);
  h.write("data", 36);
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

/** A copied FLAC keeps its source's length in the header. */
function fixFlacLength(b: Buffer, samples: number) {
  if (b.length < 42 || b.toString("latin1", 0, 4) !== "fLaC") return;
  b[21] = (b[21]! & 0xf0) | (Math.floor(samples / 2 ** 32) & 0x0f);
  b.writeUInt32BE(samples % 2 ** 32, 22);
  b.fill(0, 26, 42);
}

/** Cut a whole piece in one pass into the file `keepAt` and return its size. `toEnd` keeps everything after the start. */
export async function cutWhole(
  path: string,
  plan: Extract<OutputPlan, { kind: "copy" | "lossless" }>,
  p: Probe,
  startSec: number,
  lenSec: number,
  toEnd: boolean,
  timeoutMs: number,
  keepAt: string,
): Promise<number> {
  return withOut(path, plan.ext, async (out) => {
    const len = toEnd ? [] : ["-t", lenSec.toFixed(4)];
    let args: string[];
    if (plan.kind === "copy") {
      // Seeking after the input trims on the nearest frame; a short lead-in keeps it quick.
      const pre = Math.max(0, startSec - 3);
      const post = startSec - pre;
      args = [...(await input(path, pre, false, toEnd ? Infinity : lenSec + post)), ...(post > 0 ? ["-ss", post.toFixed(4)] : []), ...len, ...AUDIO_ONLY, "-c:a", "copy"];
    } else {
      args = [...(await input(path, startSec, true, toEnd ? Infinity : lenSec)), ...len, ...AUDIO_ONLY, "-c:a", plan.codec, ...(plan.codec === "flac" ? ["-compression_level", "2"] : [])];
    }
    const fast = plan.mux === "ipod" || plan.mux === "mp4" ? ["-movflags", "+faststart"] : [];
    // Bit-exact output, so another instance rebuilding the same piece gets the same bytes.
    const { code, stderr } = await run(["-y", ...args, ...fast, "-fflags", "+bitexact", "-f", plan.mux, out], timeoutMs);
    const size = code === 0 ? (await fs.stat(out)).size : 0;
    if (code !== 0 || size < 64) {
      console.warn("decoupe cut failed", stderr.slice(0, 300));
      throw new DiarizeError("Découpe impossible dans ce format.", 422, false, "cut");
    }
    if (plan.kind === "copy" && plan.mux === "flac") {
      const fh = await fs.open(out, "r+");
      try {
        const head = Buffer.alloc(42);
        await fh.read(head, 0, 42, 0);
        fixFlacLength(head, Math.round(lenSec * p.rate));
        await fh.write(head, 0, 42, 0);
      } finally {
        await fh.close();
      }
    }
    await fs.rename(out, keepAt);
    return size;
  });
}

/** Offset of the first audio frame after the FLAC metadata blocks. */
function flacFrames(b: Buffer): number {
  if (b.toString("latin1", 0, 4) !== "fLaC") return -1;
  for (let o = 4; o + 4 <= b.length; ) {
    const last = b[o]! & 0x80;
    o += 4 + b.readUIntBE(o + 1, 3);
    if (last) return o <= b.length ? o : -1;
  }
  return -1;
}

/** Copy one window of the source stream. `totalSec` is the length of the whole piece, given with its first window only. */
export async function copyFrames(
  path: string,
  plan: Extract<OutputPlan, { kind: "frames" }>,
  p: Probe,
  startSec: number,
  lenSec: number,
  toEnd: boolean,
  totalSec: number | null,
  timeoutMs: number,
): Promise<Buffer> {
  const pre = Math.max(0, startSec - 3);
  const post = startSec - pre;
  const chunks: Buffer[] = [];
  const { code, stderr } = await run(
    [
      ...(await input(path, pre, false, toEnd ? Infinity : lenSec + post)),
      ...(post > 0 ? ["-ss", post.toFixed(4)] : []),
      ...(toEnd ? [] : ["-t", lenSec.toFixed(4)]),
      ...AUDIO_ONLY,
      "-c:a", "copy",
      ...(plan.mux === "mp3" ? ["-write_xing", "0", "-id3v2_version", "0"] : []),
      "-fflags", "+bitexact",
      "-f", plan.mux,
      "pipe:1",
    ],
    timeoutMs,
    (c) => chunks.push(c),
  );
  const failed = () => {
    console.warn("decoupe copy failed", stderr.slice(0, 300));
    return new DiarizeError("Découpe impossible dans ce format.", 422, false, "cut");
  };
  if (code !== 0) throw failed();
  const bytes = Buffer.concat(chunks);
  if (plan.mux !== "flac" || !bytes.length) return bytes;
  const at = flacFrames(bytes);
  if (at < 0) throw failed();
  if (totalSec === null) return bytes.subarray(at);
  fixFlacLength(bytes, Math.round(totalSec * p.rate));
  return bytes;
}

/** CBR MP3 frames without tags, so consecutive windows can be joined end to end. */
export async function encodeMp3(
  path: string,
  plan: { rate: number; channels: number; kbps: number },
  startSec: number,
  lenSec: number,
  timeoutMs: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const { code, stderr } = await run(
    [
      ...(await input(path, startSec, true, lenSec)),
      ...AUDIO_ONLY,
      "-t", lenSec.toFixed(5),
      "-ac", String(plan.channels),
      "-ar", String(plan.rate),
      "-c:a", "libmp3lame",
      "-b:a", `${plan.kbps}k`,
      "-compression_level", "7",
      "-write_xing", "0",
      "-id3v2_version", "0",
      "-f", "mp3",
      "pipe:1",
    ],
    timeoutMs,
    (c) => chunks.push(c),
  );
  if (code !== 0) {
    console.warn("decoupe mp3 failed", stderr.slice(0, 300));
    throw new DiarizeError("Conversion en MP3 impossible.", 422, false, "cut");
  }
  return Buffer.concat(chunks);
}
