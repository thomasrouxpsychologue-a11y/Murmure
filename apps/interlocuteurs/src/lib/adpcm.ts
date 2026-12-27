/**
 * Isomorphic IMA ADPCM (WAV format 0x11), mono 16 kHz.
 * 8 KB per second: a two-hour session fits in about 58 MB.
 * Every block decodes on its own, so any window can be read alone.
 */

import { PCM_RATE } from "./audio-limits";

export const ADPCM_FORMAT = 0x11;
export const ADPCM_BLOCK = 512;
export const ADPCM_BLOCK_SAMPLES = (ADPCM_BLOCK - 4) * 2 + 1;
export const ADPCM_HEADER_BYTES = 60;

const INDEX = [-1, -1, -1, -1, 2, 4, 6, 8];
const STEP = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97,
  107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428,
  4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350,
  22385, 24623, 27086, 29794, 32767,
];

const clamp16 = (x: number) => (x > 32767 ? 32767 : x < -32768 ? -32768 : x);
const clampIndex = (x: number) => (x > 88 ? 88 : x < 0 ? 0 : x);

function delta(step: number, code: number): number {
  let d = step >> 3;
  if (code & 4) d += step;
  if (code & 2) d += step >> 1;
  if (code & 1) d += step >> 2;
  return code & 8 ? -d : d;
}

export function adpcmBytesFor(samples: number): number {
  return Math.ceil(samples / ADPCM_BLOCK_SAMPLES) * ADPCM_BLOCK;
}

/** WAV header for mono 16 kHz IMA ADPCM, with a fact chunk holding the sample count. */
export function adpcmWavHeader(samples: number): Uint8Array {
  const data = adpcmBytesFor(samples);
  const out = new Uint8Array(ADPCM_HEADER_BYTES);
  const v = new DataView(out.buffer);
  const put = (o: number, s: string) => {
    for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i);
  };
  put(0, "RIFF");
  v.setUint32(4, ADPCM_HEADER_BYTES - 8 + data, true);
  put(8, "WAVE");
  put(12, "fmt ");
  v.setUint32(16, 20, true);
  v.setUint16(20, ADPCM_FORMAT, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, PCM_RATE, true);
  v.setUint32(28, Math.round((PCM_RATE / ADPCM_BLOCK_SAMPLES) * ADPCM_BLOCK), true);
  v.setUint16(32, ADPCM_BLOCK, true);
  v.setUint16(34, 4, true);
  v.setUint16(36, 2, true);
  v.setUint16(38, ADPCM_BLOCK_SAMPLES, true);
  put(40, "fact");
  v.setUint32(44, 4, true);
  v.setUint32(48, samples, true);
  put(52, "data");
  v.setUint32(56, data, true);
  return out;
}

/** Sample count of a WAV written by adpcmWavHeader, or null for any other layout. */
export function readAdpcmHeader(head: Uint8Array): number | null {
  if (head.length < ADPCM_HEADER_BYTES) return null;
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const samples = v.getUint32(48, true);
  const expected = adpcmWavHeader(samples);
  for (let i = 0; i < ADPCM_HEADER_BYTES; i++) if (head[i] !== expected[i]) return null;
  return samples;
}

/** Streaming encoder: feed s16le PCM, get whole ADPCM blocks. */
export class AdpcmEncoder {
  private pending = new Int16Array(ADPCM_BLOCK_SAMPLES);
  private fill = 0;
  private carry: number | null = null;
  private index = 0;
  samples = 0;

  push(pcm: Uint8Array): Uint8Array {
    const out = new Uint8Array(adpcmBytesFor(this.fill + (pcm.length >> 1) + 1));
    let o = 0;
    let i = 0;
    const add = (s: number) => {
      this.pending[this.fill++] = s;
      this.samples += 1;
      if (this.fill === ADPCM_BLOCK_SAMPLES) {
        this.block(out, o);
        o += ADPCM_BLOCK;
        this.fill = 0;
      }
    };
    if (this.carry !== null && pcm.length) {
      add(((pcm[0]! << 8) | this.carry) << 16 >> 16);
      this.carry = null;
      i = 1;
    }
    for (; i + 1 < pcm.length; i += 2) add(((pcm[i + 1]! << 8) | pcm[i]!) << 16 >> 16);
    if (i < pcm.length) this.carry = pcm[i]!;
    return out.subarray(0, o);
  }

  finish(): Uint8Array {
    if (!this.fill) return new Uint8Array(0);
    this.pending.fill(this.pending[this.fill - 1]!, this.fill);
    const out = new Uint8Array(ADPCM_BLOCK);
    this.block(out, 0);
    this.fill = 0;
    return out;
  }

  private block(out: Uint8Array, o: number) {
    const s = this.pending;
    let pred = s[0]!;
    let idx = this.index;
    out[o] = pred & 0xff;
    out[o + 1] = (pred >> 8) & 0xff;
    out[o + 2] = idx;
    out[o + 3] = 0;
    for (let i = 1; i < ADPCM_BLOCK_SAMPLES; i++) {
      const step = STEP[idx]!;
      let diff = s[i]! - pred;
      let code = 0;
      if (diff < 0) {
        code = 8;
        diff = -diff;
      }
      if (diff >= step) {
        code |= 4;
        diff -= step;
      }
      if (diff >= step >> 1) {
        code |= 2;
        diff -= step >> 1;
      }
      if (diff >= step >> 2) code |= 1;
      pred = clamp16(pred + delta(step, code));
      idx = clampIndex(idx + INDEX[code & 7]!);
      const at = o + 4 + ((i - 1) >> 1);
      if (i & 1) out[at] = code;
      else out[at] = out[at]! | (code << 4);
    }
    this.index = idx;
  }
}

/** Decode whole ADPCM blocks into s16le PCM. */
export function decodeAdpcm(blocks: Uint8Array): Uint8Array {
  const count = Math.floor(blocks.length / ADPCM_BLOCK);
  const out = new Int16Array(count * ADPCM_BLOCK_SAMPLES);
  let o = 0;
  for (let b = 0; b < count; b++) {
    const base = b * ADPCM_BLOCK;
    let pred = ((blocks[base + 1]! << 8) | blocks[base]!) << 16 >> 16;
    let idx = clampIndex(blocks[base + 2]!);
    out[o++] = pred;
    for (let i = 1; i < ADPCM_BLOCK_SAMPLES; i++) {
      const byte = blocks[base + 4 + ((i - 1) >> 1)]!;
      const code = i & 1 ? byte & 0xf : byte >> 4;
      pred = clamp16(pred + delta(STEP[idx]!, code));
      idx = clampIndex(idx + INDEX[code & 7]!);
      out[o++] = pred;
    }
  }
  return new Uint8Array(out.buffer);
}
