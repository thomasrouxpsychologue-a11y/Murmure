import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { extensionFromName, mimeForAudio, safeAudioFileName } from "./audio-file";
import {
  CHUNK_PART_BYTES,
  REQUEST_MAX_BYTES,
  SEGMENT_SECONDS,
  SPLIT_THRESHOLD_BYTES,
} from "./audio-limits";
import { chunkWavBytes } from "./wav-split";

export {
  CHUNK_PART_BYTES,
  CHUNK_RETRY_BYTES,
  CLIENT_CHUNK_BYTES,
  LONG_AUDIO_SECONDS,
  REQUEST_MAX_BYTES,
  SEGMENT_SECONDS,
  SPLIT_THRESHOLD_BYTES,
  UPLOAD_MAX_BYTES,
  WHISPER_CHUNK_BYTES,
  WHISPER_MAX_BYTES,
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

/** @deprecated use chunkWavBytes — kept for Node Buffer callers. */
export function chunkWavBuffer(buf: Buffer, maxBytes: number): Buffer[] {
  return chunkWavBytes(new Uint8Array(buf), maxBytes).map((u) => Buffer.from(u));
}

async function chunkWithFfmpeg(
  file: File,
  segmentSeconds = SEGMENT_SECONDS,
): Promise<File[]> {
  const dir = await fs.mkdtemp(join(tmpdir(), "murmure-chunk-"));
  const ext = extensionFromName(file.name) || "bin";
  const inputPath = join(dir, `input.${ext}`);
  const seg = Math.max(30, Math.min(120, Math.round(segmentSeconds)));
  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    await fs.writeFile(inputPath, bytes);

    // Target ~CHUNK_PART size: mono 16 kHz @ 64 kbps, short segments.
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
        "-b:a",
        "64k",
        "-f",
        "segment",
        "-segment_time",
        String(seg),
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

/** Split whenever the original file exceeds one safe part (~2 Mo). */
function shouldSplit(file: File): boolean {
  return file.size > SPLIT_THRESHOLD_BYTES;
}

/**
 * Returns one or more files for Whisper.
 * ≤ ~2 Mo → one shot ; above → ~2 Mo parts (never explode tiny files).
 */
export async function prepareWhisperParts(
  file: File,
  opts?: { segmentSeconds?: number; forceSplit?: boolean },
): Promise<{
  parts: File[];
  chunked: boolean;
  method: "none" | "ffmpeg" | "wav";
}> {
  const forceSplit = Boolean(opts?.forceSplit);
  if (!forceSplit && !shouldSplit(file)) {
    return { parts: [file], chunked: false, method: "none" };
  }

  if (await hasFfmpeg()) {
    const parts = await chunkWithFfmpeg(file, opts?.segmentSeconds);
    return { parts, chunked: parts.length > 1, method: "ffmpeg" };
  }

  const name = safeAudioFileName(file.name, file.type);
  const type = mimeForAudio(name, file.type);
  if (isWavLike(name, type)) {
    const buf = new Uint8Array(await file.arrayBuffer());
    const chunks = chunkWavBytes(buf, CHUNK_PART_BYTES);
    const parts = chunks.map(
      (c, i) =>
        new File([c], `part-${String(i + 1).padStart(3, "0")}.wav`, {
          type: "audio/wav",
        }),
    );
    return { parts, chunked: parts.length > 1, method: "wav" };
  }

  if (file.size <= REQUEST_MAX_BYTES) {
    return { parts: [file], chunked: false, method: "none" };
  }

  throw new Error(
    "Fichier trop volumineux et découpage indisponible (ffmpeg absent). Exportez en WAV ou découpez le fichier avant import.",
  );
}
