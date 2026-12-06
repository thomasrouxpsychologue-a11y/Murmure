/**
 * Isomorphic PCM WAV splitter (browser + Node). No ffmpeg / Web Audio needed.
 * Supports optional overlap so diarize stitch can drop boundary duplicates.
 */

import { CHUNK_OVERLAP_SECONDS } from "./audio-limits";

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

function writeU32LE(buf: Uint8Array, off: number, value: number) {
  buf[off] = value & 0xff;
  buf[off + 1] = (value >>> 8) & 0xff;
  buf[off + 2] = (value >>> 16) & 0xff;
  buf[off + 3] = (value >>> 24) & 0xff;
}

export type WavChunkPlan = {
  chunks: Uint8Array[];
  /** Absolute start time (seconds) of each chunk in the source WAV. */
  startsSec: number[];
  overlapSec: number;
};

/**
 * Split a PCM WAV by byte budget with optional time overlap.
 * Rewrites RIFF headers for each part.
 */
export function planWavChunks(
  bytes: Uint8Array,
  maxBytes: number,
  overlapSec: number = CHUNK_OVERLAP_SECONDS,
): WavChunkPlan {
  if (bytes.length <= maxBytes) {
    return { chunks: [bytes], startsSec: [0], overlapSec: 0 };
  }
  if (bytes.length < 44) {
    throw new Error("WAV invalide : fichier trop court.");
  }
  const riff = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
  if (riff !== "RIFF") {
    throw new Error("WAV invalide : en-tête RIFF manquant.");
  }
  const dataIdx = findAscii(bytes, "data");
  if (dataIdx < 0 || dataIdx + 8 > bytes.length) {
    throw new Error("WAV invalide : chunk data introuvable.");
  }
  const dataSize = readU32LE(bytes, dataIdx + 4);
  const dataStart = dataIdx + 8;
  const header = bytes.subarray(0, dataStart);
  const pcmEnd = Math.min(bytes.length, dataStart + dataSize);
  const pcm = bytes.subarray(dataStart, pcmEnd);
  const blockAlign =
    header.length >= 36 ? Math.max(1, readU16LE(header, 32)) : 2;
  const sampleRate =
    header.length >= 28 ? Math.max(1, readU32LE(header, 24)) : 16_000;
  const payloadBudget = Math.max(
    blockAlign * 1024,
    maxBytes - header.length - 8,
  );
  const alignedBudget = Math.max(
    blockAlign,
    payloadBudget - (payloadBudget % blockAlign),
  );

  const overlapBytesRaw = Math.max(
    0,
    Math.floor(overlapSec * sampleRate) * blockAlign,
  );
  // Keep overlap well under the step so we always advance.
  const overlapBytes = Math.min(
    overlapBytesRaw - (overlapBytesRaw % blockAlign),
    Math.max(0, alignedBudget - blockAlign * 1024),
  );
  const step = Math.max(blockAlign, alignedBudget - overlapBytes);
  const effectiveOverlap =
    overlapBytes > 0 ? overlapBytes / (sampleRate * blockAlign) : 0;

  const chunks: Uint8Array[] = [];
  const startsSec: number[] = [];
  for (let off = 0; off < pcm.length; off += step) {
    const slice = pcm.subarray(off, Math.min(pcm.length, off + alignedBudget));
    const out = new Uint8Array(header.length + slice.length);
    out.set(header, 0);
    writeU32LE(out, 4, 36 + slice.length);
    writeU32LE(out, dataIdx + 4, slice.length);
    out.set(slice, header.length);
    chunks.push(out);
    startsSec.push(off / (sampleRate * blockAlign));
    if (off + alignedBudget >= pcm.length) break;
  }
  return {
    chunks: chunks.length ? chunks : [bytes],
    startsSec: startsSec.length ? startsSec : [0],
    overlapSec: chunks.length > 1 ? effectiveOverlap : 0,
  };
}

/** Split a PCM WAV by byte budget; rewrite headers for each part. */
export function chunkWavBytes(
  bytes: Uint8Array,
  maxBytes: number,
  overlapSec: number = CHUNK_OVERLAP_SECONDS,
): Uint8Array[] {
  return planWavChunks(bytes, maxBytes, overlapSec).chunks;
}

export async function splitWavBlobToFiles(
  blob: Blob,
  maxBytes: number,
  overlapSec: number = CHUNK_OVERLAP_SECONDS,
): Promise<{ parts: File[]; startsSec: number[]; overlapSec: number }> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const plan = planWavChunks(buf, maxBytes, overlapSec);
  const parts = plan.chunks.map(
    (c, i) =>
      new File([c], `part-${String(i + 1).padStart(3, "0")}.wav`, {
        type: "audio/wav",
      }),
  );
  return {
    parts,
    startsSec: plan.startsSec,
    overlapSec: plan.overlapSec,
  };
}
