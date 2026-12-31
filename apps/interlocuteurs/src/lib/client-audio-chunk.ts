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
import { closeSlices, openSpool, reopenSpool, resliceLazy, slicesOfBlob, spoolOf, type Spool } from "./slice-store";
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

function haltIfStopped(signal?: AbortSignal) {
  if (signal?.aborted) {
    const err = new Error("Traitement arrêté.");
    err.name = "AbortError";
    throw err;
  }
}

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
async function spoolFor(size: number, aside = false): Promise<Spool | null> {
  if (aside) return openSpool(size, true);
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

async function spoolBlob(blob: Blob, budget: number, onProgress?: ClientChunkProgress, retained = false, signal?: AbortSignal): Promise<File[] | null> {
  const spool = retained ? await openSpool(blob.size, true).catch(() => null) : await spoolFor(blob.size);
  if (!spool) return null;
  const total = Math.ceil(blob.size / budget);
  try {
    for (let off = 0; off < blob.size; off += 1024 * 1024) {
      haltIfStopped(signal);
      const end = Math.min(blob.size, off + 1024 * 1024);
      const bytes = new Uint8Array(await blob.slice(off, end).arrayBuffer());
      if (bytes.length !== end - off) throw new RangeError("Lecture du fichier interrompue. Réimportez-le depuis Fichiers.");
      await spool.write(bytes);
      onProgress?.({ index: Math.min(total, Math.ceil(end / budget)), total });
    }
    return await spool.slices(budget);
  } catch (err) {
    await spool.drop().catch(() => undefined);
    if (err instanceof RangeError || (err instanceof Error && (err.name === "AbortError" || /^Not(Readable|Found)Error$/.test(err.name)))) throw err;
    return retained ? null : noSpool(blob.size);
  }
}

/** Copy the file into gateway-sized slices, reading one slice at a time. */
async function splitOpaqueForServerReassemblyFromBlob(
  blob: Blob,
  budget: number,
  onProgress?: ClientChunkProgress,
  cap = STAGE_TOTAL_BYTES,
  retained = false,
  signal?: AbortSignal,
): Promise<File[]> {
  assertStagedSize(blob.size, cap);
  haltIfStopped(signal);
  if (blob.size > WHOLE_COPY_BYTES) {
    const lazy = isAppleWebKit() ? ((await spoolBlob(blob, budget, onProgress, retained, signal)) ?? (retained ? slicesOfBlob(blob, budget) : null)) : slicesOfBlob(blob, budget);
    if (lazy) {
      onProgress?.({ index: lazy.length, total: lazy.length });
      return lazy;
    }
  }
  const parts: File[] = [];
  const total = Math.max(1, Math.ceil(blob.size / budget));
  for (let off = 0; off < blob.size; off += budget) {
    haltIfStopped(signal);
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
  signal?: AbortSignal,
): Promise<File[]> {
  const reducer = new Pcm16kReducer(info);
  const encoder = new AdpcmEncoder();
  await spool.write(new Uint8Array(ADPCM_HEADER_BYTES));
  let written = ADPCM_HEADER_BYTES;
  const window = Math.max(1, Math.floor((1024 * 1024) / info.blockAlign)) * info.blockAlign;
  const end = info.dataStart + frames * info.blockAlign;
  for (let off = info.dataStart; off < end; off += window) {
    haltIfStopped(signal);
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
  aside = false,
  guard: <T>(work: () => Promise<T>) => Promise<T> = (work) => work(),
  signal?: AbortSignal,
): Promise<File[] | null> {
  haltIfStopped(signal);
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

  const spool = await guard(() => spoolFor(estimate, aside));
  if (spool) {
    try {
      return await guard(() => reduceToSpool(blob, info, frames, budget, target, spool, total, onProgress, signal));
    } catch (err) {
      await spool.drop().catch(() => undefined);
      if (aside || err instanceof RangeError || (err instanceof Error && (err.name === "AbortError" || /^Not(Readable|Found)Error$/.test(err.name)))) throw err;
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
    haltIfStopped(signal);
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
  /** `retained`: the caller keeps `blob` readable, so without device storage a large file is read from it as it is sent. */
  opts?: { partBytes?: number; onProgress?: ClientChunkProgress; force?: boolean; retained?: boolean; signal?: AbortSignal },
): Promise<ClientChunkResult> {
  const budget = sliceBudget(opts?.partBytes ?? CLIENT_UPLOAD_BYTES);
  const name = fileName || (blob instanceof File ? blob.name : "audio");
  haltIfStopped(opts?.signal);
  const head = await blob.slice(0, 16).arrayBuffer();
  const sniffed = sniffAudioExt(head);

  if (sniffed === "wav" && blob.size > budget) {
    const reduced = await reduceWavToSlices(blob, budget, opts?.onProgress, false, undefined, opts?.signal);
    if (reduced) {
      return { parts: reduced, chunked: reduced.length > 1, method: "server-mp3", uploadName: "audio.wav", uploadMime: "audio/wav" };
    }
  }
  const streamed = blob.size > STAGE_TOTAL_BYTES && (sniffed === "mp3" || sniffed === "aac") && (await isStream(blob));
  const parts = await splitOpaqueForServerReassemblyFromBlob(blob, budget, opts?.onProgress, streamed ? STREAM_MAX_BYTES : STAGE_TOTAL_BYTES, opts?.retained, opts?.signal);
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

const unreadable = (err: unknown) =>
  err instanceof RangeError || (err instanceof DOMException && /^Not(Readable|Found)Error$/.test(err.name));

/** Copy bytes to a device copy of their own, a window at a time. */
async function sealCopy(size: number, windows: AsyncIterable<Uint8Array>): Promise<{ id: string; size: number }> {
  const spool = await openSpool(size, true);
  try {
    for await (const w of windows) await spool.write(w);
    return await spool.seal();
  } catch (err) {
    await spool.drop().catch(() => undefined);
    throw err;
  }
}

async function* blobWindows(blob: Blob, onProgress?: ClientChunkProgress) {
  const total = Math.ceil(blob.size / CLIENT_UPLOAD_BYTES);
  for (let off = 0; off < blob.size; off += 1024 * 1024) {
    const end = Math.min(blob.size, off + 1024 * 1024);
    const bytes = new Uint8Array(await blob.slice(off, end).arrayBuffer());
    if (bytes.length !== end - off) throw new RangeError("Lecture du fichier interrompue. Réimportez-le depuis Fichiers.");
    onProgress?.({ index: Math.min(total, Math.ceil(end / CLIENT_UPLOAD_BYTES)), total });
    yield bytes;
  }
}

async function* partWindows(parts: File[]) {
  for (const p of parts) {
    yield new Uint8Array(
      await p.arrayBuffer().catch(() => {
        throw new RangeError("Lecture du fichier interrompue. Réimportez-le depuis Fichiers.");
      }),
    );
  }
}

/** What a waiting file needs to be sent when its turn comes. */
export type StoredAudio = {
  uploadName: string;
  uploadMime: string;
  streamed?: boolean;
  /** Bytes to send. */
  size: number;
  /** Device copy of those bytes. */
  spool: string;
};

/** The device has no room, or no storage, for a waiting file. */
export class NoDeviceRoom extends Error {}

/**
 * Keep a waiting file in the device's storage, so that any number of them
 * costs disk space and almost no memory. Same bytes as prepareClientWhisperParts.
 */
export async function storeForLater(blob: Blob, fileName: string, onProgress?: ClientChunkProgress, full = false): Promise<StoredAudio> {
  const budget = sliceBudget(CLIENT_UPLOAD_BYTES);
  const sniffed = sniffAudioExt(await blob.slice(0, 16).arrayBuffer());
  if (!blob.size) throw new Error("Fichier audio vide.");
  const room = async <T>(work: () => Promise<T>): Promise<T> => {
    if (full) throw new NoDeviceRoom("storage");
    try {
      return await work();
    } catch (err) {
      if (unreadable(err)) throw new Error("Lecture du fichier interrompue. Réimportez-le depuis Fichiers.");
      throw new NoDeviceRoom("storage");
    }
  };
  if (sniffed === "wav" && blob.size > budget) {
    let refused = false;
    let reduced: File[] | null = null;
    try {
      reduced = await reduceWavToSlices(blob, budget, onProgress, true, (work) =>
        (full ? Promise.reject(new NoDeviceRoom("storage")) : work()).catch((err) => {
          refused = !unreadable(err);
          throw err;
        }),
      );
    } catch (err) {
      if (refused) throw new NoDeviceRoom("storage");
      throw err;
    }
    const id = reduced && spoolOf(reduced);
    if (reduced && id) {
      closeSlices(reduced);
      return { uploadName: "audio.wav", uploadMime: "audio/wav", size: reduced.reduce((n, p) => n + p.size, 0), spool: id };
    }
  }
  const streamed = blob.size > STAGE_TOTAL_BYTES && (sniffed === "mp3" || sniffed === "aac") && (await isStream(blob));
  assertStagedSize(blob.size, streamed ? STREAM_MAX_BYTES : STAGE_TOTAL_BYTES);
  const { id, size } = await room(() => sealCopy(blob.size, blobWindows(blob, onProgress)));
  return { ...(streamed ? { streamed } : {}), uploadName: fileName, uploadMime: blob.type || "application/octet-stream", size, spool: id };
}

/** Move slices already prepared to a device copy of their own. */
export async function storePrepared(prepared: ClientChunkResult): Promise<StoredAudio> {
  const { parts, uploadName, uploadMime, streamed } = prepared;
  const size = parts.reduce((n, p) => n + p.size, 0);
  const meta = { ...(streamed ? { streamed } : {}), uploadName, uploadMime, size };
  const known = spoolOf(parts);
  if (known) {
    closeSlices(parts);
    return { ...meta, spool: known };
  }
  try {
    return { ...meta, spool: (await sealCopy(size, partWindows(parts))).id };
  } catch (err) {
    if (unreadable(err)) throw err;
    throw new NoDeviceRoom("storage");
  }
}

/** The slices of a stored file, or null when its copy is gone. */
export async function loadStored(audio: StoredAudio): Promise<ClientChunkResult | null> {
  const parts = await reopenSpool(audio.spool, audio.size, sliceBudget(CLIENT_UPLOAD_BYTES));
  if (!parts) return null;
  return {
    ...(audio.streamed ? { streamed: true } : {}),
    parts,
    chunked: parts.length > 1,
    method: "server-mp3",
    uploadName: audio.uploadName,
    uploadMime: audio.uploadMime,
  };
}

/** Re-slice already prepared parts into smaller ones after a gateway 413. */
export async function resliceParts(parts: File[], partBytes: number): Promise<File[]> {
  return resliceLazy(parts, sliceBudget(partBytes)) ?? splitOpaqueForServerReassemblyFromBlob(new Blob(parts), sliceBudget(partBytes), undefined, STREAM_MAX_BYTES);
}
