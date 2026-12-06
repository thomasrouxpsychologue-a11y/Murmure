/**
 * Client-side audio split without Web Audio / ffmpeg.
 * WAV PCM → RIFF (wav-split). MP3 → MPEG frame boundaries.
 * Other containers (m4a/ALAC/FLAC/…) must NOT be raw-sliced — they break
 * OpenAI. Caller keeps them whole (≤ gateway) or decodes via Web Audio.
 */

import {
  isContainerAudioExt,
  isIsoBmffHeader,
  isFlacHeader,
  isOggHeader,
  isCafHeader,
  sniffAudioExt,
} from "./audio-file";
import { splitWavBlobToFiles } from "./wav-split";

const MPEG_BITRATE_V1_L3 = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
];
const MPEG_BITRATE_V2_L3 = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
];
const MPEG_SR_V1 = [44100, 48000, 32000];
const MPEG_SR_V2 = [22050, 24000, 16000];

function isMp3NameOrType(name: string, type: string): boolean {
  return (
    /\.(mp3|mpeg)$/i.test(name) ||
    /mpeg|mp3/i.test(type)
  );
}

function isWavNameOrType(name: string, type: string): boolean {
  return /\.wa(?:v|ve)$/i.test(name) || /wav|wave/i.test(type);
}

/** Skip ID3v2 tag at start; return offset of first possible MPEG frame. */
export function skipId3v2(bytes: Uint8Array): number {
  if (
    bytes.length >= 10 &&
    bytes[0] === 0x49 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x33
  ) {
    const size =
      ((bytes[6]! & 0x7f) << 21) |
      ((bytes[7]! & 0x7f) << 14) |
      ((bytes[8]! & 0x7f) << 7) |
      (bytes[9]! & 0x7f);
    const footer = bytes[5]! & 0x10 ? 10 : 0;
    return Math.min(bytes.length, 10 + size + footer);
  }
  return 0;
}

function mpegFrameLength(header: number): number | null {
  const versionBits = (header >>> 19) & 0x3;
  const layerBits = (header >>> 17) & 0x3;
  const bitrateIdx = (header >>> 12) & 0xf;
  const srIdx = (header >>> 10) & 0x3;
  const padding = (header >>> 9) & 0x1;

  // Only Layer III (bits == 01). version 01 is reserved.
  if (layerBits !== 0x1 || versionBits === 0x1) return null;
  if (bitrateIdx === 0 || bitrateIdx === 0xf || srIdx === 0x3) return null;

  const isV1 = versionBits === 0x3;
  const bitrateKbps = (isV1 ? MPEG_BITRATE_V1_L3 : MPEG_BITRATE_V2_L3)[
    bitrateIdx
  ]!;
  const sampleRate = (isV1 ? MPEG_SR_V1 : MPEG_SR_V2)[srIdx]!;
  if (!bitrateKbps || !sampleRate) return null;

  // MPEG1 Layer III: 144 * bitrate / sr + padding
  // MPEG2/2.5 Layer III: 72 * bitrate / sr + padding
  const coeff = isV1 ? 144 : 72;
  return Math.floor((coeff * bitrateKbps * 1000) / sampleRate) + padding;
}

function readHeader(bytes: Uint8Array, off: number): number | null {
  if (off + 3 >= bytes.length) return null;
  if (bytes[off] !== 0xff || (bytes[off + 1]! & 0xe0) !== 0xe0) return null;
  return (
    ((bytes[off]! << 24) |
      (bytes[off + 1]! << 16) |
      (bytes[off + 2]! << 8) |
      bytes[off + 3]!) >>>
    0
  );
}

/** Find next MPEG frame sync at or after `from`. */
export function findMpegSync(bytes: Uint8Array, from: number): number {
  for (let i = Math.max(0, from); i + 3 < bytes.length; i++) {
    if (bytes[i] !== 0xff || (bytes[i + 1]! & 0xe0) !== 0xe0) continue;
    const header = readHeader(bytes, i);
    if (header == null) continue;
    const len = mpegFrameLength(header);
    if (len != null && len >= 24 && i + len <= bytes.length) {
      // Weak validation: next sync often follows, or we're near EOF.
      if (i + len + 3 >= bytes.length) return i;
      const next = readHeader(bytes, i + len);
      if (next != null && mpegFrameLength(next) != null) return i;
      // Accept anyway if bitrate tables decode — VBR/Xing gaps happen.
      if (len >= 48) return i;
    }
  }
  return -1;
}

/**
 * Split MP3 on frame boundaries under `maxBytes`.
 * First part keeps any leading ID3v2 tag.
 */
export function chunkMp3Bytes(bytes: Uint8Array, maxBytes: number): Uint8Array[] {
  if (bytes.length <= maxBytes) return [bytes];

  const id3End = skipId3v2(bytes);
  const pos = findMpegSync(bytes, id3End);
  if (pos < 0) {
    // Not parseable — do not raw-slice (would break OpenAI). Keep whole.
    return [bytes];
  }

  const parts: Uint8Array[] = [];
  let partStart = 0; // include ID3 only in the first part
  let cursor = pos;

  while (cursor < bytes.length) {
    const header = readHeader(bytes, cursor);
    let frameLen = header != null ? mpegFrameLength(header) : null;
    if (frameLen == null || frameLen < 24) {
      const next = findMpegSync(bytes, cursor + 1);
      if (next < 0) break;
      cursor = next;
      continue;
    }
    if (cursor + frameLen > bytes.length) {
      frameLen = bytes.length - cursor;
    }

    const wouldEnd = cursor + frameLen;
    const currentSize = wouldEnd - partStart;
    // Start a new part before exceeding budget (keep ≥1 frame per part).
    if (
      currentSize > maxBytes &&
      cursor > partStart &&
      cursor - partStart >= 64
    ) {
      parts.push(bytes.subarray(partStart, cursor));
      partStart = cursor;
    }

    cursor += frameLen;

    // If a single frame somehow exceeds budget, emit it alone.
    if (cursor - partStart > maxBytes) {
      parts.push(bytes.subarray(partStart, cursor));
      partStart = cursor;
    }
  }

  if (partStart < bytes.length) {
    parts.push(bytes.subarray(partStart, bytes.length));
  }

  return parts.length ? parts : [bytes];
}

/** @deprecated — raw slices break M4A/ALAC/FLAC. Prefer keep-whole. */
export function chunkRawBytes(bytes: Uint8Array, maxBytes: number): Uint8Array[] {
  if (bytes.length <= maxBytes) return [bytes];
  const budget = Math.max(64 * 1024, maxBytes);
  const parts: Uint8Array[] = [];
  for (let off = 0; off < bytes.length; off += budget) {
    parts.push(bytes.subarray(off, Math.min(bytes.length, off + budget)));
  }
  return parts.length ? parts : [bytes];
}

function extFromName(name: string, fallback: string): string {
  const m = name.match(/\.([a-z0-9]{1,5})$/i);
  return (m?.[1] || fallback).toLowerCase();
}

function mimeForExt(ext: string): string {
  if (ext === "mp3" || ext === "mpeg") return "audio/mpeg";
  if (ext === "m4a" || ext === "mp4" || ext === "alac") return "audio/mp4";
  if (ext === "wav" || ext === "wave") return "audio/wav";
  if (ext === "ogg" || ext === "opus") return "audio/ogg";
  if (ext === "webm") return "audio/webm";
  if (ext === "aac") return "audio/aac";
  if (ext === "flac") return "audio/flac";
  if (ext === "caf") return "audio/x-caf";
  return "application/octet-stream";
}

export type ByteSplitMethod = "wav" | "mp3" | "whole" | "bytes";

function looksLikeContainer(bytes: Uint8Array, name: string, type: string): boolean {
  const ext = extFromName(name, "");
  if (isContainerAudioExt(ext)) return true;
  if (/m4a|mp4|aac|alac|flac|ogg|opus|webm|caf/i.test(type)) return true;
  const sniffed = sniffAudioExt(bytes);
  if (sniffed && sniffed !== "wav" && sniffed !== "mp3") return true;
  return (
    isIsoBmffHeader(bytes) ||
    isFlacHeader(bytes) ||
    isOggHeader(bytes) ||
    isCafHeader(bytes)
  );
}

/**
 * Split any Plaud-ish blob under `maxBytes` without Web Audio.
 * M4A/ALAC/FLAC/… → returned as a single whole file (never raw-sliced).
 */
export async function splitAudioBlobWithoutWebAudio(
  blob: Blob,
  maxBytes: number,
  fileName: string,
): Promise<{ parts: File[]; method: ByteSplitMethod }> {
  const budget = Math.max(256 * 1024, maxBytes);
  const name = fileName || (blob instanceof File ? blob.name : "audio");
  const type = blob.type || "";
  const ext = extFromName(name, isMp3NameOrType(name, type) ? "mp3" : "bin");

  if (isWavNameOrType(name, type)) {
    const parts = await splitWavBlobToFiles(blob, budget);
    return { parts, method: "wav" };
  }

  const bytes = new Uint8Array(await blob.arrayBuffer());

  // Sniff WAV even with wrong extension / empty MIME (common on iOS).
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    const parts = await splitWavBlobToFiles(blob, budget);
    return { parts, method: "wav" };
  }

  const looksMp3 =
    isMp3NameOrType(name, type) ||
    (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
    (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0);

  if (looksMp3 && !looksLikeContainer(bytes, name, type)) {
    const chunks = chunkMp3Bytes(bytes, budget);
    const parts = chunks.map(
      (c, i) =>
        new File([c], `part-${String(i + 1).padStart(3, "0")}.mp3`, {
          type: "audio/mpeg",
        }),
    );
    return { parts, method: "mp3" };
  }

  // Container formats: never raw-byte-split (breaks OpenAI). Keep whole;
  // caller / ensureGatewayParts must Web-Audio decode if over gateway.
  const outExt =
    sniffAudioExt(bytes) ||
    (ext !== "bin" ? ext : "m4a");
  const mime = mimeForExt(outExt);
  const whole = new File([bytes], name || `audio.${outExt}`, { type: mime });
  return { parts: [whole], method: "whole" };
}
