/**
 * Découpage d’un enregistrement par séance, dans Murmure.
 * L’original est copié tel quel. Chaque séance est un fichier dérivé.
 * Aucune diarisation : les bornes de séance sont fournies, pas les locuteurs.
 */

import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export type SeanceRange = {
  start: number;
  end: number;
};

export type StoredAudioPiece = {
  name: string;
  fileName: string;
  bytes: number;
  sha256: string;
  start?: number;
  end?: number;
};

export type SeanceSplitResult = {
  id: string;
  original: StoredAudioPiece & { unchanged: true };
  seances: StoredAudioPiece[];
};

const MAX_AUDIO_BYTES = 80 * 1024 * 1024;
const MAX_SEANCES = 40;
const AUDIO_EXTS = new Set([
  ".wav",
  ".wave",
  ".mp3",
  ".m4a",
  ".aac",
  ".ogg",
  ".oga",
  ".webm",
  ".flac",
  ".wma",
  ".mp4",
]);

export function audioDirectory(): string {
  return process.env.MURMURE_SEANCE_AUDIO || path.join(process.cwd(), ".seance-audio");
}

export function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function safeJobId(value: string): string | null {
  const id = value.trim().toLowerCase();
  if (!/^[a-z0-9-]{8,64}$/.test(id)) return null;
  return id;
}

function safePieceName(value: string): string | null {
  const name = value.trim().toLowerCase();
  if (name === "original") return name;
  if (/^seance-[1-9][0-9]{0,2}$/.test(name)) return name;
  return null;
}

function extensionOf(fileName: string): string {
  const ext = path.extname(fileName || "").toLowerCase();
  if (AUDIO_EXTS.has(ext)) return ext;
  return "";
}

export function isWavBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WAVE"
  );
}

type WavPcm = {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  data: Buffer;
};

function readChunk(
  buffer: Buffer,
  offset: number,
): { id: string; size: number; dataStart: number; next: number } | null {
  if (offset + 8 > buffer.length) return null;
  const id = buffer.toString("ascii", offset, offset + 4);
  const size = buffer.readUInt32LE(offset + 4);
  const dataStart = offset + 8;
  const next = dataStart + size + (size % 2);
  if (dataStart + size > buffer.length) return null;
  return { id, size, dataStart, next };
}

export function parseWavPcm(buffer: Buffer): WavPcm {
  if (!isWavBuffer(buffer)) {
    throw new Error("Le fichier WAV est illisible.");
  }
  let offset = 12;
  let fmt: Omit<WavPcm, "data"> | null = null;
  let data: Buffer | null = null;
  while (offset + 8 <= buffer.length) {
    const chunk = readChunk(buffer, offset);
    if (!chunk) break;
    if (chunk.id === "fmt ") {
      if (chunk.size < 16) throw new Error("Le fichier WAV est illisible.");
      const audioFormat = buffer.readUInt16LE(chunk.dataStart);
      const channels = buffer.readUInt16LE(chunk.dataStart + 2);
      const sampleRate = buffer.readUInt32LE(chunk.dataStart + 4);
      const byteRate = buffer.readUInt32LE(chunk.dataStart + 8);
      const blockAlign = buffer.readUInt16LE(chunk.dataStart + 12);
      const bitsPerSample = buffer.readUInt16LE(chunk.dataStart + 14);
      let resolved = audioFormat;
      if (audioFormat === 65534 && chunk.size >= 40) {
        resolved = buffer.readUInt16LE(chunk.dataStart + 24);
      }
      fmt = {
        audioFormat: resolved,
        channels,
        sampleRate,
        byteRate,
        blockAlign,
        bitsPerSample,
      };
    } else if (chunk.id === "data") {
      data = buffer.subarray(chunk.dataStart, chunk.dataStart + chunk.size);
    }
    offset = chunk.next;
  }
  if (!fmt || !data) throw new Error("Le fichier WAV est illisible.");
  if (fmt.audioFormat !== 1) {
    throw new Error("Seuls les fichiers WAV PCM peuvent être découpés ici.");
  }
  if (fmt.channels < 1 || fmt.sampleRate < 1 || fmt.blockAlign < 1) {
    throw new Error("Le fichier WAV est illisible.");
  }
  return { ...fmt, data };
}

export function wavDurationSeconds(buffer: Buffer): number {
  const wav = parseWavPcm(buffer);
  const frames = Math.floor(wav.data.length / wav.blockAlign);
  return frames / wav.sampleRate;
}

export function encodePcmWav(input: {
  samples: Int16Array;
  sampleRate: number;
  channels?: number;
}): Buffer {
  const channels = input.channels ?? 1;
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const dataSize = input.samples.length * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(input.sampleRate, 24);
  buffer.writeUInt32LE(input.sampleRate * blockAlign, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < input.samples.length; i += 1) {
    buffer.writeInt16LE(input.samples[i] ?? 0, 44 + i * 2);
  }
  return buffer;
}

export function sliceWav(buffer: Buffer, start: number, end: number): Buffer {
  const wav = parseWavPcm(buffer);
  const frames = Math.floor(wav.data.length / wav.blockAlign);
  const duration = frames / wav.sampleRate;
  if (!(start >= 0) || !(end > start) || start >= duration) {
    throw new Error("Les bornes de séance sont hors de l’enregistrement.");
  }
  const startFrame = Math.min(frames, Math.max(0, Math.floor(start * wav.sampleRate)));
  const endFrame = Math.min(frames, Math.max(startFrame + 1, Math.ceil(end * wav.sampleRate)));
  const slice = wav.data.subarray(
    startFrame * wav.blockAlign,
    endFrame * wav.blockAlign,
  );
  const dataSize = slice.length;
  const out = Buffer.alloc(44 + dataSize);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + dataSize, 4);
  out.write("WAVE", 8);
  out.write("fmt ", 12);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(wav.channels, 22);
  out.writeUInt32LE(wav.sampleRate, 24);
  out.writeUInt32LE(wav.byteRate, 28);
  out.writeUInt16LE(wav.blockAlign, 32);
  out.writeUInt16LE(wav.bitsPerSample, 34);
  out.write("data", 36);
  out.writeUInt32LE(dataSize, 40);
  slice.copy(out, 44);
  return out;
}

export function parseSeanceRanges(raw: unknown, duration?: number): SeanceRange[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      throw new Error("Les bornes de séance sont illisibles.");
    }
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("Indiquez au moins une séance à découper.");
  }
  if (value.length > MAX_SEANCES) {
    throw new Error("Trop de séances pour un seul enregistrement.");
  }
  return value.map((item, index) => {
    if (!item || typeof item !== "object") {
      throw new Error(`La séance ${index + 1} est incomplète.`);
    }
    const row = item as { start?: unknown; end?: unknown };
    const start = typeof row.start === "number" ? row.start : Number(row.start);
    const end = typeof row.end === "number" ? row.end : Number(row.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      throw new Error(`La séance ${index + 1} a des bornes invalides.`);
    }
    if (duration != null && start >= duration) {
      throw new Error(`La séance ${index + 1} commence après la fin de l’enregistrement.`);
    }
    return { start, end };
  });
}

function ffmpegAvailable(): boolean {
  const probe = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" });
  return probe.status === 0;
}

function decodeToWav(sourcePath: string, wavPath: string): void {
  if (!ffmpegAvailable()) {
    throw new Error(
      "Ce format demande une copie WAV pour le découpage. L’original n’est pas modifié.",
    );
  }
  const result = spawnSync(
    "ffmpeg",
    ["-y", "-i", sourcePath, "-acodec", "pcm_s16le", wavPath],
    { encoding: "utf8" },
  );
  if (result.status !== 0 || !existsSync(wavPath)) {
    throw new Error("Le fichier audio n’a pas pu être lu pour le découpage.");
  }
}

function jobDir(id: string): string {
  return path.join(audioDirectory(), id);
}

function writeManifest(dir: string, result: SeanceSplitResult): void {
  writeFileSync(path.join(dir, "manifest.json"), `${JSON.stringify(result, null, 2)}\n`, {
    mode: 0o600,
  });
}

export function splitAudioBySeance(input: {
  fileName: string;
  original: Buffer;
  seances: SeanceRange[];
  decodedWav?: Buffer;
}): SeanceSplitResult {
  if (input.original.length === 0) {
    throw new Error("Le fichier audio est vide.");
  }
  if (input.original.length > MAX_AUDIO_BYTES) {
    throw new Error("Le fichier audio est trop volumineux.");
  }
  const ext = extensionOf(input.fileName) || (isWavBuffer(input.original) ? ".wav" : "");
  if (!ext) {
    throw new Error("Format audio non pris en charge.");
  }
  if (!Array.isArray(input.seances) || input.seances.length === 0) {
    throw new Error("Indiquez au moins une séance à découper.");
  }

  const id = randomUUID();
  const dir = jobDir(id);
  mkdirSync(dir, { recursive: true });
  const originalName = `original${ext}`;
  const originalPath = path.join(dir, originalName);
  writeFileSync(originalPath, input.original, { mode: 0o600 });
  const storedOriginal = readFileSync(originalPath);
  const originalHash = sha256Hex(input.original);
  if (sha256Hex(storedOriginal) !== originalHash) {
    throw new Error("L’original n’a pas pu être conservé intact.");
  }

  let wav = input.original;
  let tempDir: string | null = null;
  try {
    if (!isWavBuffer(wav)) {
      if (input.decodedWav && isWavBuffer(input.decodedWav)) {
        wav = input.decodedWav;
      } else {
        tempDir = mkdtempSync(path.join(os.tmpdir(), "murmure-seance-"));
        const decodedPath = path.join(tempDir, "decode.wav");
        decodeToWav(originalPath, decodedPath);
        wav = readFileSync(decodedPath);
      }
    }
    const duration = wavDurationSeconds(wav);
    const seances: StoredAudioPiece[] = [];
    input.seances.forEach((range, index) => {
      const piece = sliceWav(wav, range.start, Math.min(range.end, duration));
      const fileName = `seance-${index + 1}.wav`;
      writeFileSync(path.join(dir, fileName), piece, { mode: 0o600 });
      seances.push({
        name: `seance-${index + 1}`,
        fileName,
        bytes: piece.length,
        sha256: sha256Hex(piece),
        start: range.start,
        end: range.end,
      });
    });

    const after = readFileSync(originalPath);
    if (sha256Hex(after) !== originalHash || after.length !== input.original.length) {
      throw new Error("L’original a été modifié pendant le découpage.");
    }

    const result: SeanceSplitResult = {
      id,
      original: {
        name: "original",
        fileName: originalName,
        bytes: after.length,
        sha256: originalHash,
        unchanged: true,
      },
      seances,
    };
    writeManifest(dir, result);
    return result;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

export function loadSeanceSplit(id: string): SeanceSplitResult | null {
  const safe = safeJobId(id);
  if (!safe) return null;
  try {
    const parsed = JSON.parse(
      readFileSync(path.join(jobDir(safe), "manifest.json"), "utf8"),
    ) as SeanceSplitResult;
    if (!parsed || parsed.id !== safe || !parsed.original || !Array.isArray(parsed.seances)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function readAudioPiece(
  id: string,
  piece: string,
): { fileName: string; bytes: Buffer; contentType: string } | null {
  const split = loadSeanceSplit(id);
  const name = safePieceName(piece);
  if (!split || !name) return null;
  const row =
    name === "original"
      ? split.original
      : split.seances.find((item) => item.name === name);
  if (!row) return null;
  const filePath = path.join(jobDir(split.id), row.fileName);
  if (!existsSync(filePath)) return null;
  const bytes = readFileSync(filePath);
  const ext = path.extname(row.fileName).toLowerCase();
  const contentType =
    ext === ".wav" || ext === ".wave"
      ? "audio/wav"
      : ext === ".mp3"
        ? "audio/mpeg"
        : ext === ".m4a" || ext === ".mp4"
          ? "audio/mp4"
          : ext === ".ogg" || ext === ".oga"
            ? "audio/ogg"
            : ext === ".webm"
              ? "audio/webm"
              : ext === ".flac"
                ? "audio/flac"
                : "application/octet-stream";
  return { fileName: row.fileName, bytes, contentType };
}
