import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { extensionFromName, mimeForAudio, safeAudioFileName } from "./audio-file";
import {
  CLIENT_CHUNK_BYTES,
  LONG_AUDIO_SECONDS,
  REQUEST_MAX_BYTES,
  SEGMENT_SECONDS,
  WHISPER_CHUNK_BYTES,
} from "./audio-limits";
import { chunkWavBytes } from "./wav-split";

export {
  CLIENT_CHUNK_BYTES,
  LONG_AUDIO_SECONDS,
  REQUEST_MAX_BYTES,
  SEGMENT_SECONDS,
  UPLOAD_MAX_BYTES,
  WHISPER_CHUNK_BYTES,
} from "./audio-limits";

const execFileAsync = promisify(execFile);

let ffmpegOk: boolean | null = null;

export async function hasFfmpeg(): Promise<boolean> {
  if (ffmpegOk != null) return ffmpegOk;
  try {
    await execFileAsync("ffmpeg", ["-version"], { timeout: 5000 });
    ffmpegOk = true;
  } catch {
    ffmpegOk = false;
  }
  return ffmpegOk;
}

function isWavLike(name: string, type: string): boolean {
  return /\.wav$/i.test(name) || type.includes("wav") || type.includes("wave");
}

async function probeDurationSeconds(inputPath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        inputPath,
      ],
      { timeout: 30_000 },
    );
    const n = Number.parseFloat(String(stdout).trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** @deprecated use chunkWavBytes — kept for Node Buffer callers. */
export function chunkWavBuffer(buf: Buffer, maxBytes: number): Buffer[] {
  return chunkWavBytes(new Uint8Array(buf), maxBytes).map((u) => Buffer.from(u));
}

async function chunkWithFfmpeg(file: File): Promise<File[]> {
  const dir = await fs.mkdtemp(join(tmpdir(), "murmure-chunk-"));
  const ext = extensionFromName(file.name) || "bin";
  const inputPath = join(dir, `input.${ext}`);
  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    await fs.writeFile(inputPath, bytes);

    const pattern = join(dir, "part-%03d.mp3");
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-i",
        inputPath,
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "libmp3lame",
        "-q:a",
        "5",
        "-f",
        "segment",
        "-segment_time",
        String(SEGMENT_SECONDS),
        "-reset_timestamps",
        "1",
        pattern,
      ],
      { timeout: 180_000, maxBuffer: 8 * 1024 * 1024 },
    );

    const names = (await fs.readdir(dir))
      .filter((n) => /^part-\d+\.mp3$/i.test(n))
      .sort();
    if (!names.length) {
      throw new Error("Découpage ffmpeg : aucune partie produite.");
    }
    const files: File[] = [];
    for (const n of names) {
      const partBuf = await fs.readFile(join(dir, n));
      files.push(
        new File([new Uint8Array(partBuf)], n, { type: "audio/mpeg" }),
      );
    }
    return files;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function shouldSplit(file: File): Promise<boolean> {
  if (file.size > REQUEST_MAX_BYTES) return true;
  if (!(await hasFfmpeg())) return file.size > REQUEST_MAX_BYTES;

  const dir = await fs.mkdtemp(join(tmpdir(), "murmure-probe-"));
  const ext = extensionFromName(file.name) || "bin";
  const inputPath = join(dir, `probe.${ext}`);
  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    await fs.writeFile(inputPath, bytes);
    const duration = await probeDurationSeconds(inputPath);
    if (duration != null && duration > LONG_AUDIO_SECONDS) return true;
    return file.size > REQUEST_MAX_BYTES;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Returns one or more short files for Whisper.
 * Splits by size OR duration (long Plaud mp3s crash the host on a single call).
 */
export async function prepareWhisperParts(file: File): Promise<{
  parts: File[];
  chunked: boolean;
  method: "none" | "ffmpeg" | "wav";
}> {
  if (!(await shouldSplit(file))) {
    return { parts: [file], chunked: false, method: "none" };
  }

  if (await hasFfmpeg()) {
    const parts = await chunkWithFfmpeg(file);
    return { parts, chunked: parts.length > 1, method: "ffmpeg" };
  }

  const name = safeAudioFileName(file.name, file.type);
  const type = mimeForAudio(name, file.type);
  if (isWavLike(name, type)) {
    const buf = new Uint8Array(await file.arrayBuffer());
    const chunks = chunkWavBytes(buf, REQUEST_MAX_BYTES);
    const parts = chunks.map(
      (c, i) =>
        new File([c], `part-${String(i + 1).padStart(3, "0")}.wav`, {
          type: "audio/wav",
        }),
    );
    return { parts, chunked: parts.length > 1, method: "wav" };
  }

  // No ffmpeg + compressed audio: only if already under per-request max.
  if (file.size <= REQUEST_MAX_BYTES) {
    return { parts: [file], chunked: false, method: "none" };
  }

  throw new Error(
    "Fichier trop volumineux et découpage indisponible (ffmpeg absent). Exportez en WAV ou découpez le fichier avant import.",
  );
}
