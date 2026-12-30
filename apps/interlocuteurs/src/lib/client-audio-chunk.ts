import { ADPCM_HEADER_BYTES, AdpcmEncoder, adpcmBytesFor, adpcmWavHeader } from "./adpcm";
import { isAppleWebKit, sniffAudioExt } from "./audio-file";
import {
  CLIENT_UPLOAD_BYTES,
  GATEWAY_MAX_BYTES,
  MAX_AUDIO_SECONDS,
  MAX_AUDIO_TOLERANCE_SECONDS,
  PCM_RATE,
  MIN_UPLOAD_BYTES,
  PCM_BYTES_PER_SEC,
  sizeCap,
  STAGE_TOTAL_BYTES,
  STREAM_MAX_BYTES,
  WHOLE_COPY_BYTES,
} from "./audio-limits";
import { openFrameIndex } from "./frame-index";
import { openSpool, resliceLazy, slicesOfBlob, type Spool } from "./slice-store";
import { canReduceWav, parseWavInfo, Pcm16kReducer, wavHeader16k } from "./wav-split";

export { CLIENT_UPLOAD_BYTES, GATEWAY_MAX_BYTES, sizeCap, UPLOAD_MAX_BYTES } from "./audio-limits";

/** Most a device keeps in memory when it has no storage for a large file. */
const MEMORY_FALLBACK_BYTES = 256 * 1024 * 1024;

export type ClientChunkProgress = (info: { index: number; total: number }) => void;

export type ClientChunkResult = {
  parts: File[];
  chunked: boolean;
  /** Opaque slices of one file, reassembled and decoded on the server. */
  method: "server-mp3";
  /** Name and MIME of the reassembled bytes. */
  uploadName: string;
  uploadMime: string;
  /** A raw MP3 or AAC stream too large to be held whole on the server: sent as it is converted. */
  streamed?: boolean;
};

function sliceBudget(partBytes: number): number {
  // Never exceed gateway — keep a wide multipart margin.
  return Math.max(MIN_UPLOAD_BYTES, Math.min(partBytes, CLIENT_UPLOAD_BYTES, GATEWAY_MAX_BYTES - 96 * 1024));
}

function chunkFile(bits: BlobPart[], i: number): File {
  return new File(bits, `audio-chunk-${String(i).padStart(4, "0")}.bin`, {
    type: "application/octet-stream",
  });
}

const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function assertStagedSize(size: number, cap = STAGE_TOTAL_BYTES) {
  if (size > cap) {
    throw new Error(
      `Fichier trop volumineux (${Math.round(size / (1024 * 1024))} Mo, max ${sizeCap(cap)}). ${cap > STAGE_TOTAL_BYTES ? "Découpez l’enregistrement." : "Exportez en MP3 ou découpez l’enregistrement."}`,
    );
  }
}

/** Whether the server can convert this file while it arrives. */
async function isStream(blob: Blob): Promise<boolean> {
  const read = async (a: number, b: number) => new Uint8Array(await blob.slice(a, Math.min(b, blob.size)).arrayBuffer());
  const index = await openFrameIndex(read, blob.size);
  return Boolean(index && index.at < 32 * 1024 * 1024);
}

/** Storage for a large file on Safari, or null to keep it in memory. */
async function spoolFor(size: number): Promise<Spool | null> {
  if (size <= WHOLE_COPY_BYTES || !isAppleWebKit()) return null;
  try {
    return await openSpool(size);
  } catch {
    return noSpool(size);
  }
}

function noSpool(size: number): null {
  if (size <= MEMORY_FALLBACK_BYTES) return null;
  throw new Error(`Pas assez d’espace libre sur cet appareil pour préparer ce fichier (${Math.round(size / (1024 * 1024))} Mo). Libérez de l’espace ou découpez l’enregistrement.`);
}

async function spoolBlob(blob: Blob, budget: number, onProgress?: ClientChunkProgress): Promise<File[] | null> {
  const spool = await spoolFor(blob.size);
  if (!spool) return null;
  const total = Math.ceil(blob.size / budget);
  try {
    for (let off = 0; off < blob.size; off += 1024 * 1024) {
      const end = Math.min(blob.size, off + 1024 * 1024);
      const bytes = new Uint8Array(await blob.slice(off, end).arrayBuffer());
      if (bytes.length !== end - off) throw new RangeError("Lecture du fichier interrompue. Réimportez-le depuis Fichiers.");
      await spool.write(bytes);
      onProgress?.({ index: Math.min(total, Math.ceil(end / budget)), total });
    }
    return await spool.slices(budget);
  } catch (err) {
    await spool.drop().catch(() => undefined);
    if (err instanceof RangeError || (err instanceof DOMException && /^Not(Readable|Found)Error$/.test(err.name))) throw err;
    return noSpool(blob.size);
  }
}

/** Copy the file into gateway-sized slices, reading one slice at a time. */
async function splitOpaqueForServerReassemblyFromBlob(
  blob: Blob,
  budget: number,
  onProgress?: ClientChunkProgress,
  cap = STAGE_TOTAL_BYTES,
): Promise<File[]> {
  assertStagedSize(blob.size, cap);
  if (blob.size > WHOLE_COPY_BYTES) {
    const lazy = isAppleWebKit() ? await spoolBlob(blob, budget, onProgress) : slicesOfBlob(blob, budget);
    if (lazy) {
      onProgress?.({ index: lazy.length, total: lazy.length });
      return lazy;
    }
  }
  const parts: File[] = [];
  const total = Math.max(1, Math.ceil(blob.size / budget));
  for (let off = 0; off < blob.size; off += budget) {
    const end = Math.min(blob.size, off + budget);
    const ab = await blob.slice(off, end).arrayBuffer();
    if (ab.byteLength !== end - off) {
      throw new Error("Lecture du fichier interrompue. Réimportez-le depuis Fichiers.");
    }
    parts.push(chunkFile([ab], parts.length));
    onProgress?.({ index: parts.length, total });
    if (parts.length % 8 === 0) await yieldToUi();
  }
  return parts;
}

/** The same reduction as below, written to the device's storage. */
async function reduceToSpool(
  blob: Blob,
  info: NonNullable<ReturnType<typeof parseWavInfo>>,
  frames: number,
  budget: number,
  target: boolean,
  spool: Spool,
  total: number,
  onProgress?: ClientChunkProgress,
): Promise<File[]> {
  const reducer = new Pcm16kReducer(info);
  const encoder = new AdpcmEncoder();
  await spool.write(new Uint8Array(ADPCM_HEADER_BYTES));
  let written = ADPCM_HEADER_BYTES;
  const window = Math.max(1, Math.floor((1024 * 1024) / info.blockAlign)) * info.blockAlign;
  const end = info.dataStart + frames * info.blockAlign;
  for (let off = info.dataStart; off < end; off += window) {
    const stop = Math.min(end, off + window);
    const src = new Uint8Array(await blob.slice(off, stop).arrayBuffer());
    if (src.byteLength !== stop - off) throw new RangeError("Lecture du fichier interrompue. Réimportez-le depuis Fichiers.");
    const out = encoder.push(target ? src : reducer.push(src));
    await spool.write(out);
    written += out.length;
    onProgress?.({ index: Math.min(total, Math.ceil(written / budget)), total });
  }
  await spool.write(encoder.finish());
  await spool.patch(adpcmWavHeader(encoder.samples));
  onProgress?.({ index: total, total });
  return spool.slices(budget);
}

/**
 * PCM WAV → 16 kHz mono WAV slices, streamed in small windows.
 * Anything longer than one slice is stored as 4-bit ADPCM, which needs a
 * quarter of the uploads and lets many hours fit the staging cap.
 * Plain JS on the samples: no Web Audio, no full-file decode in memory.
 */
async function reduceWavToSlices(
  blob: Blob,
  budget: number,
  onProgress?: ClientChunkProgress,
): Promise<File[] | null> {
  const head = new Uint8Array(await blob.slice(0, Math.min(blob.size, 256 * 1024)).arrayBuffer());
  const info = parseWavInfo(head);
  if (!canReduceWav(info)) return null;
  const available = blob.size - info.dataStart;
  const dataLen = info.dataSize > 0 && info.dataSize <= available ? info.dataSize : available;
  const frames = Math.floor(dataLen / info.blockAlign);
  const seconds = frames / info.sampleRate;
  if (seconds > MAX_AUDIO_SECONDS + MAX_AUDIO_TOLERANCE_SECONDS) {
    throw new Error(`Enregistrement trop long (max ${MAX_AUDIO_SECONDS / 3600} h). Découpez-le en plusieurs fichiers.`);
  }
  const compact = 44 + seconds * PCM_BYTES_PER_SEC > CLIENT_UPLOAD_BYTES;
  const target = info.format === 1 && info.channels === 1 && info.sampleRate === PCM_RATE && info.bitsPerSample === 16;
  if (target && !compact) return null;

  const estimate = compact
    ? ADPCM_HEADER_BYTES + adpcmBytesFor(Math.ceil(seconds * PCM_RATE))
    : 44 + Math.ceil(seconds * PCM_BYTES_PER_SEC);
  const total = Math.max(1, Math.ceil(estimate / budget));
  assertStagedSize(estimate);

  const spool = await spoolFor(estimate);
  if (spool) {
    try {
      return await reduceToSpool(blob, info, frames, budget, target, spool, total, onProgress);
    } catch (err) {
      await spool.drop().catch(() => undefined);
      if (err instanceof RangeError || (err instanceof DOMException && /^Not(Readable|Found)Error$/.test(err.name))) throw err;
      noSpool(estimate);
    }
  }

  const reducer = new Pcm16kReducer(info);
  const encoder = compact ? new AdpcmEncoder() : null;
  const parts: File[] = [];
  let cur = new Uint8Array(budget);
  // dataSize 0 tells the server to read to the end of the stream.
  if (!encoder) cur.set(wavHeader16k(0), 0);
  let fill = encoder ? ADPCM_HEADER_BYTES : 44;
  const write = (bytes: Uint8Array) => {
    for (let p = 0; p < bytes.length; ) {
      const n = Math.min(budget - fill, bytes.length - p);
      cur.set(bytes.subarray(p, p + n), fill);
      fill += n;
      p += n;
      if (fill === budget) {
        parts.push(chunkFile([cur], parts.length));
        cur = new Uint8Array(budget);
        fill = 0;
        onProgress?.({ index: Math.min(total, parts.length), total });
      }
    }
  };
  const window = Math.max(1, Math.floor((1024 * 1024) / info.blockAlign)) * info.blockAlign;
  const end = info.dataStart + frames * info.blockAlign;
  for (let off = info.dataStart; off < end; off += window) {
    const stop = Math.min(end, off + window);
    const src = new Uint8Array(await blob.slice(off, stop).arrayBuffer());
    if (src.byteLength !== stop - off) {
      throw new Error("Lecture du fichier interrompue. Réimportez-le depuis Fichiers.");
    }
    const pcm = target ? src : reducer.push(src);
    write(encoder ? encoder.push(pcm) : pcm);
    await yieldToUi();
  }
  if (encoder) write(encoder.finish());
  if (fill) parts.push(chunkFile([cur.slice(0, fill)], parts.length));
  if (encoder) {
    const first = new Uint8Array(await parts[0]!.arrayBuffer());
    first.set(adpcmWavHeader(encoder.samples), 0);
    parts[0] = chunkFile([first], 0);
  }
  onProgress?.({ index: total, total });
  return parts;
}

/**
 * Every format on every device takes the same path: gateway-sized slices of
 * the file, decoded by ffmpeg on the server. Never Web Audio.
 */
export async function prepareClientWhisperParts(
  blob: Blob,
  fileName?: string,
  opts?: { partBytes?: number; onProgress?: ClientChunkProgress; force?: boolean },
): Promise<ClientChunkResult> {
  const budget = sliceBudget(opts?.partBytes ?? CLIENT_UPLOAD_BYTES);
  const name = fileName || (blob instanceof File ? blob.name : "audio");
  const head = await blob.slice(0, 16).arrayBuffer();
  const sniffed = sniffAudioExt(head);

  if (sniffed === "wav" && blob.size > budget) {
    const reduced = await reduceWavToSlices(blob, budget, opts?.onProgress);
    if (reduced) {
      return { parts: reduced, chunked: reduced.length > 1, method: "server-mp3", uploadName: "audio.wav", uploadMime: "audio/wav" };
    }
  }
  const streamed = blob.size > STAGE_TOTAL_BYTES && (sniffed === "mp3" || sniffed === "aac") && (await isStream(blob));
  const parts = await splitOpaqueForServerReassemblyFromBlob(blob, budget, opts?.onProgress, streamed ? STREAM_MAX_BYTES : STAGE_TOTAL_BYTES);
  if (!parts.length) throw new Error("Fichier audio vide.");
  return {
    ...(streamed ? { streamed } : {}),
    parts,
    chunked: parts.length > 1,
    method: "server-mp3",
    uploadName: name,
    uploadMime: blob.type || "application/octet-stream",
  };
}

/** Re-slice already prepared parts into smaller ones after a gateway 413. */
export async function resliceParts(parts: File[], partBytes: number): Promise<File[]> {
  return resliceLazy(parts, sliceBudget(partBytes)) ?? splitOpaqueForServerReassemblyFromBlob(new Blob(parts), sliceBudget(partBytes), undefined, STREAM_MAX_BYTES);
}
