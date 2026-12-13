/**
 * Server-side audio normalize via ffmpeg → 16-bit PCM WAV mono 16 kHz.
 * OpenAI diarize is picky about containers (ALAC, exotic WAV, FLAC, CAF…).
 * Convert before upload whenever the payload is not already a happy path.
 */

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
  // 1 = PCM, 0xFFFE = extensible (still often PCM; ffmpeg if unsure).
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

/**
 * Convert unless already PCM WAV mono 16 kHz.
 * MP3 / M4A / FLAC / stereo or 44.1 kHz WAV → always ffmpeg first
 * (never ship raw MPEG frame-slices to OpenAI).
 */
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

/**
 * Prefer magic bytes over the upload filename.
 * Staged opaque chunks were historically labeled `audio.mp3` even for M4A/FLAC —
 * trusting the name first made ffmpeg fail (413/502 after a long Plaud import).
 */
function inputExtFor(bytes: Uint8Array, name: string): string {
  if (isRiffWaveHeader(bytes)) return "wav";
  if (isMpegAudioHeader(bytes)) return "mp3";
  // ISO BMFF (m4a/mp4/alac/aac)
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
  // WebM / Matroska EBML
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

  const dir = await fs.mkdtemp(join(tmpdir(), "interlocuteurs-norm-"));
  const ext = inputExtFor(bytes, name);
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
    return {
      bytes: new Uint8Array(out),
      filename: "audio.wav",
      mime: "audio/wav",
    };
  } catch (err) {
    const detail =
      err instanceof Error ? err.message.slice(0, 200) : "échec ffmpeg";
    throw new Error(
      `Impossible de convertir ce fichier audio (ffmpeg). Vérifiez qu’il s’agit bien d’un fichier audio. (${detail})`,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
