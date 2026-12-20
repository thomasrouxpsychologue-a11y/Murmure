/**
 * Server-side audio normalize via ffmpeg → 16-bit PCM WAV mono 16 kHz.
 * OpenAI diarize is picky about containers (ALAC, exotic WAV, FLAC, CAF…).
 * Convert before upload whenever the payload is not already a happy path.
 *
 * MP3/WAV/FLAC/OGG: stdin/stdout pipes (no disk).
 * M4A/MP4/CAF/WEBM: same-request /tmp files (moov needs seekable input;
 * pipe:0 yields empty WAV). Cross-request staging is still forbidden.
 */

import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  extensionFromName,
  isMpegAudioHeader,
  isRiffWaveHeader,
} from "./audio-file";

const execFileAsync = promisify(execFile);

let ffmpegBin: string | null | undefined;
let ffmpegOk: boolean | null = null;

/** Prefer PATH ffmpeg; fall back to bundled ffmpeg-static (published hosts). */
async function resolveFfmpegBin(): Promise<string | null> {
  if (ffmpegBin !== undefined) return ffmpegBin;
  try {
    await execFileAsync("ffmpeg", ["-version"], { timeout: 5_000 });
    ffmpegBin = "ffmpeg";
    return ffmpegBin;
  } catch {
    /* try static binary */
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const staticPath = require("ffmpeg-static") as string | null;
    if (staticPath) {
      await execFileAsync(staticPath, ["-version"], { timeout: 5_000 });
      ffmpegBin = staticPath;
      return ffmpegBin;
    }
  } catch {
    /* absent */
  }
  ffmpegBin = null;
  return null;
}

export async function hasFfmpeg(): Promise<boolean> {
  if (ffmpegOk != null) return ffmpegOk;
  ffmpegOk = Boolean(await resolveFfmpegBin());
  return ffmpegOk;
}

function findAscii(hay: Uint8Array, needle: string): number {
  const n = new TextEncoder().encode(needle);
  outer: for (let i = 0; i <= hay.length - n.length; i++) {
    for (let j = 0; j < n.length; j++) {
      if (hay[i + j] !== n[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function readU16LE(buf: Uint8Array, off: number): number {
  return buf[off]! | (buf[off + 1]! << 8);
}

function readU32LE(buf: Uint8Array, off: number): number {
  return (
    (buf[off]! |
      (buf[off + 1]! << 8) |
      (buf[off + 2]! << 16) |
      (buf[off + 3]! << 24)) >>>
    0
  );
}

/** True when RIFF/WAVE fmt is PCM (1) or WAVE_FORMAT_EXTENSIBLE PCM. */
export function isPcmWavBytes(bytes: Uint8Array): boolean {
  if (!isRiffWaveHeader(bytes) || bytes.length < 44) return false;
  const fmtIdx = findAscii(bytes, "fmt ");
  if (fmtIdx < 0 || fmtIdx + 10 > bytes.length) return false;
  const audioFormat = readU16LE(bytes, fmtIdx + 8);
  return audioFormat === 1;
}

/** Already Whisper-optimal: PCM s16le, mono, 16 kHz. */
export function isTargetPcmWav16kMono(bytes: Uint8Array): boolean {
  if (!isPcmWavBytes(bytes) || bytes.length < 44) return false;
  const fmtIdx = findAscii(bytes, "fmt ");
  if (fmtIdx < 0 || fmtIdx + 16 > bytes.length) return false;
  const channels = readU16LE(bytes, fmtIdx + 10);
  const sampleRate = readU32LE(bytes, fmtIdx + 12);
  return channels === 1 && sampleRate === 16_000;
}

export function needsOpenAiNormalize(
  bytes: Uint8Array,
  name: string,
  mime: string,
): boolean {
  if (!bytes.length) return false;
  if (isTargetPcmWav16kMono(bytes)) return false;
  void name;
  void mime;
  return true;
}

function inputExtFor(bytes: Uint8Array, name: string): string {
  if (isRiffWaveHeader(bytes)) return "wav";
  if (isMpegAudioHeader(bytes)) return "mp3";
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return "m4a";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x66 &&
    bytes[1] === 0x4c &&
    bytes[2] === 0x61 &&
    bytes[3] === 0x43
  ) {
    return "flac";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x4f &&
    bytes[1] === 0x67 &&
    bytes[2] === 0x67 &&
    bytes[3] === 0x53
  ) {
    return "ogg";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x63 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x66 &&
    bytes[3] === 0x66
  ) {
    return "caf";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return "webm";
  }
  const fromName = extensionFromName(name);
  if (fromName) return fromName === "wave" ? "wav" : fromName;
  return "bin";
}

/** ISO BMFF / CAF / Matroska need a seekable file — pipe:0 yields empty WAV. */
function needsSeekableFile(ext: string): boolean {
  return (
    ext === "m4a" ||
    ext === "mp4" ||
    ext === "aac" ||
    ext === "alac" ||
    ext === "caf" ||
    ext === "webm" ||
    ext === "mov" ||
    ext === "3gp"
  );
}

function runFfmpegPipe(
  bin: string,
  input: Uint8Array,
  args: string[],
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error("ffmpeg timeout (120s)"));
    }, 120_000);

    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const detail = Buffer.concat(stderr).toString("utf8").slice(0, 200);
        reject(new Error(detail || `ffmpeg exit ${code}`));
        return;
      }
      resolve(new Uint8Array(Buffer.concat(stdout)));
    });

    child.stdin.on("error", () => {
      /* ignore EPIPE when ffmpeg rejects early */
    });
    child.stdin.end(Buffer.from(input));
  });
}

async function runFfmpegTempFiles(
  bin: string,
  bytes: Uint8Array,
  ext: string,
): Promise<Uint8Array> {
  const dir = await fs.mkdtemp(join(tmpdir(), "interlocuteurs-norm-"));
  const inputPath = join(dir, `input.${ext}`);
  const outputPath = join(dir, "out.wav");
  try {
    await fs.writeFile(inputPath, bytes);
    await execFileAsync(
      bin,
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        inputPath,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        outputPath,
      ],
      { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const out = await fs.readFile(outputPath);
    if (!out.length) {
      throw new Error("ffmpeg a produit un WAV vide.");
    }
    return new Uint8Array(out);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Decode any common container → mono 16 kHz PCM s16le WAV.
 * Returns null when ffmpeg is absent (caller keeps original bytes).
 */
export async function normalizeToPcmWav16k(
  bytes: Uint8Array,
  name: string,
): Promise<{ bytes: Uint8Array; filename: string; mime: string } | null> {
  const bin = await resolveFfmpegBin();
  if (!bin) return null;

  const ext = inputExtFor(bytes, name);

  try {
    let out: Uint8Array;

    if (needsSeekableFile(ext)) {
      out = await runFfmpegTempFiles(bin, bytes, ext);
    } else {
      const formatHint =
        ext === "mp3"
          ? ["-f", "mp3"]
          : ext === "wav"
            ? ["-f", "wav"]
            : ext === "flac"
              ? ["-f", "flac"]
              : ext === "ogg"
                ? ["-f", "ogg"]
                : [];
      out = await runFfmpegPipe(bin, bytes, [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        ...formatHint,
        "-i",
        "pipe:0",
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        "-f",
        "wav",
        "pipe:1",
      ]);
      // Guard: tiny output with large input → retry via seekable temp file.
      if (out.length < 1000 && bytes.length > 10_000) {
        out = await runFfmpegTempFiles(bin, bytes, ext === "bin" ? "mp3" : ext);
      }
    }

    if (!out.length || out.length < 44) {
      throw new Error("ffmpeg a produit un WAV vide.");
    }
    return {
      bytes: out,
      filename: "audio.wav",
      mime: "audio/wav",
    };
  } catch (err) {
    const detail =
      err instanceof Error ? err.message.slice(0, 200) : "échec ffmpeg";
    throw new Error(
      `Impossible de convertir ce fichier audio (ffmpeg). Vérifiez qu’il s’agit bien d’un fichier audio. (${detail})`,
    );
  }
}
