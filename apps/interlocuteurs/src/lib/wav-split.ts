/**
 * Isomorphic PCM WAV helpers (browser + Node). No ffmpeg / Web Audio needed.
 */

import { PCM_BYTES_PER_SEC, PCM_RATE } from "./audio-limits";

function ascii(buf: Uint8Array, off: number): string {
  return String.fromCharCode(buf[off]!, buf[off + 1]!, buf[off + 2]!, buf[off + 3]!);
}

function readU16LE(buf: Uint8Array, off: number): number {
  return buf[off]! | (buf[off + 1]! << 8);
}

function readU32LE(buf: Uint8Array, off: number): number {
  return (
    (buf[off]! | (buf[off + 1]! << 8) | (buf[off + 2]! << 16) | (buf[off + 3]! << 24)) >>>
    0
  );
}

export type WavInfo = {
  format: number;
  channels: number;
  sampleRate: number;
  blockAlign: number;
  bitsPerSample: number;
  dataStart: number;
  /** Declared data size; may exceed the bytes actually present. */
  dataSize: number;
};

/** Walk RIFF chunks to find fmt and data. */
export function parseWavInfo(bytes: Uint8Array): WavInfo | null {
  if (bytes.length < 12 || ascii(bytes, 0) !== "RIFF" || ascii(bytes, 8) !== "WAVE") {
    return null;
  }
  let fmt: Omit<WavInfo, "dataStart" | "dataSize"> | null = null;
  let off = 12;
  while (off + 8 <= bytes.length) {
    const id = ascii(bytes, off);
    const size = readU32LE(bytes, off + 4);
    const body = off + 8;
    if (id === "fmt " && body + 16 <= bytes.length) {
      let format = readU16LE(bytes, body);
      if (format === 0xfffe && size >= 40 && body + 26 <= bytes.length) {
        format = readU16LE(bytes, body + 24);
      }
      fmt = {
        format,
        channels: readU16LE(bytes, body + 2),
        sampleRate: readU32LE(bytes, body + 4),
        blockAlign: readU16LE(bytes, body + 12),
        bitsPerSample: readU16LE(bytes, body + 14),
      };
    } else if (id === "data") {
      if (!fmt || !fmt.channels || !fmt.sampleRate || !fmt.blockAlign) return null;
      return { ...fmt, dataStart: body, dataSize: size };
    }
    off = body + size + (size & 1);
  }
  return null;
}

/** Canonical 44-byte header for mono 16 kHz s16le. */
export function wavHeader16k(dataBytes: number): Uint8Array {
  const out = new Uint8Array(44);
  const v = new DataView(out.buffer);
  const put = (o: number, s: string) => {
    for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i);
  };
  put(0, "RIFF");
  v.setUint32(4, 36 + dataBytes, true);
  put(8, "WAVE");
  put(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, PCM_RATE, true);
  v.setUint32(28, PCM_BYTES_PER_SEC, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  put(36, "data");
  v.setUint32(40, dataBytes, true);
  return out;
}

export function wrapPcm16k(pcm: Uint8Array): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  out.set(wavHeader16k(pcm.length), 0);
  out.set(pcm, 44);
  return out;
}

/** PCM payload of a WAV, clamped to the bytes present. */
export function wavPcm(bytes: Uint8Array): Uint8Array {
  const info = parseWavInfo(bytes);
  if (!info) throw new Error("WAV invalide : en-tête RIFF manquant.");
  const end =
    info.dataSize === 0 || info.dataStart + info.dataSize > bytes.length
      ? bytes.length
      : info.dataStart + info.dataSize;
  const len = end - info.dataStart;
  return bytes.subarray(info.dataStart, info.dataStart + len - (len % info.blockAlign));
}

/** True when the PCM is effectively digital silence. */
export function isSilentPcm(pcm: Uint8Array): boolean {
  const v = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let i = 0; i + 1 < pcm.byteLength; i += 2) {
    if (Math.abs(v.getInt16(i, true)) > 64) return false;
  }
  return true;
}

/** Whether a WAV can be converted to 16 kHz mono in plain JS. */
export function canReduceWav(info: WavInfo | null): info is WavInfo {
  if (!info) return false;
  if (info.channels < 1 || info.channels > 8) return false;
  if (info.sampleRate < 4_000 || info.sampleRate > 192_000) return false;
  const bytesPer = info.bitsPerSample / 8;
  if (info.blockAlign !== info.channels * bytesPer) return false;
  if (info.format === 1) return [8, 16, 24, 32].includes(info.bitsPerSample);
  if (info.format === 3) return info.bitsPerSample === 32;
  return false;
}

/**
 * Streaming downmix + resample to mono 16 kHz s16le. Feed whole frames.
 * Uses box averaging when downsampling.
 */
export class Pcm16kReducer {
  private pos = 0;
  private acc = 0;
  private n = 0;
  private last = 0;
  private readonly ratio: number;
  constructor(private readonly info: WavInfo) {
    this.ratio = info.sampleRate / PCM_RATE;
  }

  push(frames: Uint8Array): Uint8Array {
    const { channels, blockAlign, bitsPerSample, format } = this.info;
    const v = new DataView(frames.buffer, frames.byteOffset, frames.byteLength);
    const count = Math.floor(frames.byteLength / blockAlign);
    const out = new Int16Array(Math.ceil(count / this.ratio) + 2);
    let o = 0;
    const step = bitsPerSample / 8;
    for (let i = 0; i < count; i++) {
      let s = 0;
      for (let c = 0; c < channels; c++) {
        const p = i * blockAlign + c * step;
        if (format === 3) s += v.getFloat32(p, true) * 32767;
        else if (step === 2) s += v.getInt16(p, true);
        else if (step === 1) s += (v.getUint8(p) - 128) * 256;
        else if (step === 3) s += v.getInt16(p + 1, true);
        else s += v.getInt32(p, true) / 65536;
      }
      s /= channels;
      if (this.ratio >= 1) {
        this.acc += s;
        this.n += 1;
        this.pos += 1;
        if (this.pos >= this.ratio) {
          this.pos -= this.ratio;
          out[o++] = clamp16(this.acc / this.n);
          this.acc = 0;
          this.n = 0;
        }
      } else {
        while (this.pos < 1) {
          out[o++] = clamp16(this.last + (s - this.last) * this.pos);
          this.pos += this.ratio;
        }
        this.pos -= 1;
        this.last = s;
      }
    }
    return new Uint8Array(out.buffer, 0, o * 2);
  }
}

function clamp16(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return Math.max(-32768, Math.min(32767, Math.round(x)));
}
