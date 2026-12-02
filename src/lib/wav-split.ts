/**
 * Isomorphic PCM WAV splitter (browser + Node). No ffmpeg / Web Audio needed.
 */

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

/** Split a PCM WAV by byte budget; rewrite headers for each part. */
export function chunkWavBytes(bytes: Uint8Array, maxBytes: number): Uint8Array[] {
  if (bytes.length <= maxBytes) return [bytes];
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
  const blockAlign = header.length >= 36 ? Math.max(1, readU16LE(header, 32)) : 2;
  const payloadBudget = Math.max(blockAlign * 1024, maxBytes - header.length - 8);
  const alignedBudget = Math.max(blockAlign, payloadBudget - (payloadBudget % blockAlign));

  const parts: Uint8Array[] = [];
  for (let off = 0; off < pcm.length; off += alignedBudget) {
    const slice = pcm.subarray(off, Math.min(pcm.length, off + alignedBudget));
    const out = new Uint8Array(header.length + slice.length);
    out.set(header, 0);
    writeU32LE(out, 4, 36 + slice.length);
    writeU32LE(out, dataIdx + 4, slice.length);
    out.set(slice, header.length);
    parts.push(out);
  }
  return parts.length ? parts : [bytes];
}

export async function splitWavBlobToFiles(
  blob: Blob,
  maxBytes: number,
): Promise<File[]> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const chunks = chunkWavBytes(buf, maxBytes);
  return chunks.map(
    (c, i) =>
      new File([c], `part-${String(i + 1).padStart(3, "0")}.wav`, {
        type: "audio/wav",
      }),
  );
}
