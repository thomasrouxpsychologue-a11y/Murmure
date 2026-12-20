import {
  blobLooksLikeWav,
  isAppleWebKit,
  isContainerAudioExt,
  sniffAudioExt,
} from "./audio-file";
import {
  CHUNK_OVERLAP_SECONDS,
  CHUNK_PART_BYTES,
  CHUNK_RETRY_BYTES,
  CLIENT_CHUNK_BYTES,
  CLIENT_UPLOAD_BYTES,
  GATEWAY_MAX_BYTES,
  REQUEST_MAX_BYTES,
  SEGMENT_SECONDS,
  SPLIT_THRESHOLD_BYTES,
  UPLOAD_MAX_BYTES,
  WHISPER_CHUNK_BYTES,
  WHISPER_MAX_BYTES,
} from "./audio-limits";
import { splitAudioBlobWithoutWebAudio } from "./byte-audio-split";
import { splitWavBlobToFiles } from "./wav-split";

export {
  CHUNK_OVERLAP_SECONDS,
  CHUNK_PART_BYTES,
  CHUNK_RETRY_BYTES,
  CLIENT_CHUNK_BYTES,
  CLIENT_UPLOAD_BYTES,
  GATEWAY_MAX_BYTES,
  REQUEST_MAX_BYTES,
  SPLIT_THRESHOLD_BYTES,
  UPLOAD_MAX_BYTES,
  WHISPER_CHUNK_BYTES,
  WHISPER_MAX_BYTES,
};

/** Whisper-friendly PCM rate — smaller WAVs, fewer Safari OOM. */
const TARGET_RATE = 16_000;

function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

/** Encode mono 16-bit PCM WAV at a fixed sample rate from mixed floats. */
export function encodeMonoPcmWav(
  samples: Float32Array,
  sampleRate: number,
): Blob {
  const dataSize = samples.length * 2;
  const ab = new ArrayBuffer(44 + dataSize);
  const view = new DataView(ab);

  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, "WAVE");
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([ab], { type: "audio/wav" });
}

/** Encode a mono 16-bit PCM WAV slice from an AudioBuffer (source rate). */
export function encodeWavSlice(
  buffer: AudioBuffer,
  startSample: number,
  endSample: number,
): Blob {
  const channels = buffer.numberOfChannels;
  const rate = buffer.sampleRate;
  const start = Math.max(0, Math.min(startSample, buffer.length));
  const end = Math.max(start, Math.min(endSample, buffer.length));
  const samples = end - start;
  const mixed = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += buffer.getChannelData(c)[start + i]!;
    }
    mixed[i] = sum / channels;
  }
  return encodeMonoPcmWav(mixed, rate);
}

/** Linear resample + mixdown to mono TARGET_RATE for Whisper-sized parts. */
function mixdownResampleTo16k(
  buffer: AudioBuffer,
  startSample: number,
  endSample: number,
): Float32Array {
  const channels = buffer.numberOfChannels;
  const srcRate = buffer.sampleRate;
  const start = Math.max(0, Math.min(startSample, buffer.length));
  const end = Math.max(start, Math.min(endSample, buffer.length));
  const srcLen = end - start;
  if (srcLen <= 0) return new Float32Array(0);

  const duration = srcLen / srcRate;
  const outLen = Math.max(1, Math.round(duration * TARGET_RATE));
  const out = new Float32Array(outLen);
  const channelData: Float32Array[] = [];
  for (let c = 0; c < channels; c++) {
    channelData.push(buffer.getChannelData(c));
  }

  for (let i = 0; i < outLen; i++) {
    const srcPos = start + (i * srcRate) / TARGET_RATE;
    const i0 = Math.floor(srcPos);
    const i1 = Math.min(end - 1, i0 + 1);
    const frac = srcPos - i0;
    let s0 = 0;
    let s1 = 0;
    for (let c = 0; c < channels; c++) {
      s0 += channelData[c]![i0]!;
      s1 += channelData[c]![i1]!;
    }
    s0 /= channels;
    s1 /= channels;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

/** MP3/M4A/ogg/webm/… — compressed containers. */
export function isLikelyCompressedAudio(name: string, type: string): boolean {
  return (
    /\.(mp3|mpeg|m4a|mp4|aac|alac|ogg|opus|webm|flac|caf)$/i.test(name) ||
    /mpeg|mp3|mp4|m4a|aac|alac|ogg|opus|webm|flac|caf/i.test(type)
  );
}

/** iPhone: slice opaque server-mp3 before full-file copy (picker clears on input reset). */
export function shouldWebkitOpaqueFastPath(file: File): boolean {
  if (typeof window === "undefined") return false;
  if (!isAppleWebKit()) return false;
  if (file.size <= CLIENT_UPLOAD_BYTES) return false;
  const name = file.name || "";
  const type = (file.type || "").split(";")[0]?.trim() || "";
  if (isLikelyCompressedAudio(name, type)) return true;
  if (!type || type === "application/octet-stream") return true;
  return false;
}

/** Containers that must be decoded (never frame/byte-split). Includes MP3. */
export function isUnsplittableContainer(name: string, type: string): boolean {
  const ext = (name.match(/\.([a-z0-9]{1,5})$/i)?.[1] || "").toLowerCase();
  if (ext === "mp3" || ext === "mpeg") return true;
  if (isContainerAudioExt(ext)) return true;
  return /mpeg|mp3|m4a|mp4|aac|alac|flac|ogg|opus|webm|caf/i.test(type);
}

/** Split whenever the file is larger than one safe piece. */
export async function shouldClientSplit(blob: Blob): Promise<boolean> {
  return blob.size > SPLIT_THRESHOLD_BYTES;
}

export type ClientChunkResult = {
  parts: File[];
  chunked: boolean;
  /**
   * Primary live path: `webaudio` / `wav` → small PCM WAV POSTs (no staging).
   * `whole` = one compressed POST ≤ gateway (server ffmpeg, single request).
   * `server-mp3` = legacy opaque slices (avoid — multi-instance /tmp fails live).
   */
  method:
    | "none"
    | "wav"
    | "webaudio"
    | "mp3"
    | "bytes"
    | "whole"
    | "server-mp3";
  /** Absolute start (sec) of each part in the original timeline. */
  partStartsSec: number[];
  /** Overlap seconds between consecutive parts (0 if none). */
  overlapSec: number;
};

/**
 * iPhone / iPad Safari: never full-file WebAudio decode (Plaud → OOM / tab crash).
 * Desktop: WebAudio → small WAV POSTs (no cross-request staging).
 */
export function preferServerMp3Pipeline(): boolean {
  if (typeof navigator === "undefined") return false;
  if (isAppleWebKit()) return true;
  const ua = navigator.userAgent || "";
  return /Android|Mobile|iPhone|iPad|iPod/i.test(ua);
}

/**
 * Opaque byte slices of the original compressed file for server reassembly.
 * NOT frame/container-sliced for OpenAI — server concatenates then ffmpeg.
 */
function splitOpaqueForServerReassembly(
  bytes: Uint8Array,
  partBytes: number,
  fileName: string,
  mime?: string,
): ClientChunkResult {
  // Never exceed gateway — Cursor apps returns bare JSON 413 above ~512 KiB.
  // ≥96 KiB multipart margin under 512 KiB gateway — zero 413 first.
  const budget = Math.max(
    48 * 1024,
    Math.min(partBytes, CLIENT_UPLOAD_BYTES, GATEWAY_MAX_BYTES - 96 * 1024),
  );
  const parts: File[] = [];
  for (let off = 0; off < bytes.length; off += budget) {
    const slice = bytes.subarray(off, Math.min(bytes.length, off + budget));
    const i = parts.length;
    parts.push(
      new File(
        [slice],
        `audio-chunk-${String(i).padStart(3, "0")}.bin`,
        { type: "application/octet-stream" },
      ),
    );
  }
  if (!parts.length) {
    parts.push(
      new File([bytes], fileName || "audio.bin", {
        type: mime || "application/octet-stream",
      }),
    );
  }
  return {
    parts,
    chunked: parts.length > 1,
    method: "server-mp3",
    partStartsSec: parts.map(() => 0),
    overlapSec: 0,
  };
}

function opaqueSliceBudget(partBytes: number): number {
  return Math.max(
    48 * 1024,
    Math.min(partBytes, CLIENT_UPLOAD_BYTES, GATEWAY_MAX_BYTES - 96 * 1024),
  );
}

/**
 * Opaque slices without loading the whole Blob into RAM (Safari Plaud OOM).
 * Reads one gateway-sized slice at a time via blob.slice().
 */
export type ClientChunkProgress = (info: {
  index: number;
  total: number;
}) => void;

async function splitOpaqueForServerReassemblyFromBlob(
  blob: Blob,
  partBytes: number,
  fileName: string,
  mime?: string,
  onProgress?: ClientChunkProgress,
): Promise<ClientChunkResult> {
  const budget = opaqueSliceBudget(partBytes);
  const parts: File[] = [];
  const total = blob.size;
  const chunkTotal = Math.max(1, Math.ceil(total / budget));
  for (let off = 0; off < total; off += budget) {
    const end = Math.min(total, off + budget);
    const slice = blob.slice(off, end);
    onProgress?.({ index: parts.length + 1, total: chunkTotal });
    const ab = await slice.arrayBuffer();
    const i = parts.length;
    parts.push(
      new File(
        [ab],
        `audio-chunk-${String(i).padStart(3, "0")}.bin`,
        { type: "application/octet-stream" },
      ),
    );
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
  if (!parts.length) {
    const ab = await blob.slice(0).arrayBuffer();
    parts.push(
      new File([ab], fileName || "audio.bin", {
        type: mime || "application/octet-stream",
      }),
    );
  }
  return {
    parts,
    chunked: parts.length > 1,
    method: "server-mp3",
    partStartsSec: parts.map(() => 0),
    overlapSec: 0,
  };
}

/**
 * Decode compressed audio (mp3/m4a/…) via Web Audio → PCM WAV 16 kHz mono
 * with optional overlap. Never uploads raw MPEG frame slices.
 */
async function splitViaWebAudio(
  blob: Blob,
  partBytes: number,
  overlapSec: number = CHUNK_OVERLAP_SECONDS,
): Promise<ClientChunkResult> {
  const AudioCtx =
    typeof window !== "undefined"
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext
      : undefined;
  if (!AudioCtx) {
    throw new Error("Découpage audio indisponible sur ce navigateur.");
  }

  const ctx = new AudioCtx();
  try {
    const raw = await blob.arrayBuffer();
    let audio: AudioBuffer;
    try {
      audio = await ctx.decodeAudioData(raw.slice(0));
    } catch {
      throw new Error(
        "Impossible de décoder ce fichier audio (MP3/M4A…). Exportez en WAV mono 16 kHz depuis Plaud, puis réimportez.",
      );
    }

    // Cap by byte budget AND wall-clock so each part stays gateway-safe.
    const maxOutSamples = Math.max(
      TARGET_RATE,
      Math.floor((partBytes - 44) / 2),
    );
    const maxByTime = Math.floor(
      Math.min(SEGMENT_SECONDS, 120) * TARGET_RATE,
    );
    const windowOut = Math.min(maxOutSamples, maxByTime);

    const srcWindow = Math.max(
      audio.sampleRate,
      Math.round((windowOut * audio.sampleRate) / TARGET_RATE),
    );
    const overlapSrc = Math.max(
      0,
      Math.min(
        Math.round(overlapSec * audio.sampleRate),
        Math.floor(srcWindow / 2),
      ),
    );
    const step = Math.max(audio.sampleRate, srcWindow - overlapSrc);
    const effectiveOverlap =
      overlapSrc > 0 && step < srcWindow
        ? overlapSrc / audio.sampleRate
        : 0;

    const parts: File[] = [];
    const partStartsSec: number[] = [];

    for (let start = 0; start < audio.length; start += step) {
      const end = Math.min(audio.length, start + srcWindow);
      const pcm = mixdownResampleTo16k(audio, start, end);
      // If still over budget (edge), emit sequential non-overlapping PCM slices.
      const pcmBudget = Math.max(
        TARGET_RATE,
        Math.floor((partBytes - 44) / 2),
      );
      for (let s = 0; s < pcm.length; s += pcmBudget) {
        const slice = pcm.subarray(s, Math.min(pcm.length, s + pcmBudget));
        const wav = encodeMonoPcmWav(slice, TARGET_RATE);
        parts.push(
          new File(
            [wav],
            `part-${String(parts.length + 1).padStart(3, "0")}.wav`,
            { type: "audio/wav" },
          ),
        );
        partStartsSec.push(start / audio.sampleRate + s / TARGET_RATE);
        // Only the first slice of a window keeps the designed overlap; further
        // emergency slices are contiguous (no extra overlap).
        if (pcm.length <= pcmBudget) break;
      }
      if (end >= audio.length) break;
    }

    if (!parts.length) {
      throw new Error("Découpage : aucune partie produite.");
    }

    return {
      parts,
      chunked: parts.length > 1,
      method: "webaudio",
      partStartsSec,
      overlapSec: parts.length > 1 ? effectiveOverlap : 0,
    };
  } finally {
    void ctx.close().catch(() => undefined);
  }
}

/**
 * Découpe dès que le fichier dépasse une part.
 * WAV PCM → découpe RIFF (avec overlap).
 * MP3/M4A (téléphone) → envoi entier ou chunks opaques → ffmpeg serveur
 *   (jamais Web Audio OOM, jamais découpe MPEG pour OpenAI).
 * Desktop MP3: Web Audio → WAV si possible, sinon même pipeline serveur.
 */
export async function prepareClientWhisperParts(
  blob: Blob,
  fileName?: string,
  opts?: {
    force?: boolean;
    partBytes?: number;
    overlapSec?: number;
    onProgress?: ClientChunkProgress;
  },
): Promise<ClientChunkResult> {
  const force = Boolean(opts?.force);
  const overlapSec = opts?.overlapSec ?? CHUNK_OVERLAP_SECONDS;
  // Floor must stay UNDER gateway — never Math.max(1 Mo, …) (that caused perpetual 413).
  let partBytes = Math.max(
    48 * 1024,
    Math.min(
      opts?.partBytes ?? CLIENT_UPLOAD_BYTES,
      CLIENT_UPLOAD_BYTES,
      GATEWAY_MAX_BYTES - 96 * 1024,
      WHISPER_MAX_BYTES,
    ),
  );
  const name = fileName || (blob instanceof File ? blob.name : "audio");
  const type = blob.type || "";
  const asFile = (): File =>
    blob instanceof File
      ? blob
      : new File([blob], name || "audio.wav", {
          type: type || "application/octet-stream",
        });

  let sniffedExt = "";
  try {
    const head = await blob.slice(0, 16).arrayBuffer();
    sniffedExt = sniffAudioExt(head);
  } catch {
    sniffedExt = "";
  }
  const looksMp3 =
    sniffedExt === "mp3" ||
    /\.(mp3|mpeg)$/i.test(name) ||
    /mpeg|mp3/i.test(type);
  const sniffedCompressed =
    Boolean(sniffedExt) && sniffedExt !== "wav";
  const compressed =
    isLikelyCompressedAudio(name, type) || looksMp3 || sniffedCompressed;
  const looksWav =
    !compressed &&
    (sniffedExt === "wav" ||
      /\.wa(?:v|ve)$/i.test(name) ||
      /wav|wave/i.test(type) ||
      (await blobLooksLikeWav(blob)));

  // Single-POST only when the whole file fits under the hard gateway cap.
  const gatewayBudget = Math.min(
    CLIENT_UPLOAD_BYTES,
    GATEWAY_MAX_BYTES - 96 * 1024,
  );

  const safeExt =
    sniffedExt ||
    (looksMp3
      ? "mp3"
      : name.match(/\.([a-z0-9]{1,5})$/i)?.[1]?.toLowerCase() || "bin");
  const safeName = /\.[a-z0-9]{1,5}$/i.test(name) ? name : `audio.${safeExt}`;
  const safeMime =
    looksMp3 || safeExt === "mp3"
      ? "audio/mpeg"
      : type || "application/octet-stream";
  const wholeCompressedFile = (): File =>
    new File([blob], safeName || "audio.bin", { type: safeMime });

  /**
   * Compressed (Plaud MP3/M4A/FLAC/…).
   * Safari/WebKit: opaque ≤192 KiB slices → server ffmpeg (never decodeAudioData).
   * Desktop: WebAudio → small PCM WAV POSTs when decode succeeds.
   */
  if (looksMp3 || sniffedCompressed || compressed) {
    if (preferServerMp3Pipeline()) {
      if (blob.size <= gatewayBudget) {
        return {
          parts: [wholeCompressedFile()],
          chunked: false,
          method: "whole",
          partStartsSec: [0],
          overlapSec: 0,
        };
      }
      const opaque = await splitOpaqueForServerReassemblyFromBlob(
        blob,
        partBytes,
        safeName,
        safeMime,
        opts?.onProgress,
      );
      return opaque;
    }
    try {
      return await splitViaWebAudio(blob, partBytes, overlapSec);
    } catch (decodeErr) {
      if (blob.size <= gatewayBudget) {
        return {
          parts: [wholeCompressedFile()],
          chunked: false,
          method: "whole",
          partStartsSec: [0],
          overlapSec: 0,
        };
      }
      return splitOpaqueForServerReassemblyFromBlob(
        blob,
        partBytes,
        safeName,
        safeMime,
        opts?.onProgress,
      );
    }
  }

  if (blob.size <= partBytes && !force) {
    return {
      parts: [asFile()],
      chunked: false,
      method: "none",
      partStartsSec: [0],
      overlapSec: 0,
    };
  }

  if (force && blob.size <= partBytes) {
    if (blob.size <= gatewayBudget) {
      return {
        parts: [asFile()],
        chunked: false,
        method: "none",
        partStartsSec: [0],
        overlapSec: 0,
      };
    }
    partBytes = Math.max(64 * 1024, Math.min(gatewayBudget, Math.floor(blob.size / 2)));
  } else if (blob.size <= partBytes) {
    return {
      parts: [asFile()],
      chunked: false,
      method: "none",
      partStartsSec: [0],
      overlapSec: 0,
    };
  }

  if (looksWav) {
    const split = await splitWavBlobToFiles(blob, partBytes, overlapSec);
    return {
      parts: split.parts,
      chunked: split.parts.length > 1,
      method: "wav",
      partStartsSec: split.startsSec,
      overlapSec: split.overlapSec,
    };
  }

  const unsplittable =
    isUnsplittableContainer(name, type) ||
    (Boolean(sniffedExt) && sniffedExt !== "wav");

  // Desktop compressed: try Web Audio → WAV; fallback server whole / opaque.
  if (unsplittable || compressed) {
    try {
      return await splitViaWebAudio(blob, partBytes, overlapSec);
    } catch (decodeErr) {
      if (blob.size <= gatewayBudget) {
        return {
          parts: [asFile()],
          chunked: false,
          method: "whole",
          partStartsSec: [0],
          overlapSec: 0,
        };
      }
      try {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        return splitOpaqueForServerReassembly(bytes, partBytes, name);
      } catch {
        const tip =
          looksMp3 || sniffedExt === "mp3"
            ? "Impossible de préparer ce MP3. Réessayez, ou exportez en WAV mono 16 kHz depuis Plaud."
            : decodeErr instanceof Error
              ? decodeErr.message
              : "Impossible de découper ce fichier compressé. Exportez en WAV mono 16 kHz depuis Plaud.";
        throw new Error(tip);
      }
    }
  }

  // Fallback (unknown type): try Web Audio, then keep-whole / opaque server.
  try {
    return await splitViaWebAudio(blob, partBytes, overlapSec);
  } catch {
    const split = await splitAudioBlobWithoutWebAudio(blob, partBytes, name);
    if (split.method === "mp3") {
      // Never upload MPEG frame-slices to OpenAI.
      if (blob.size <= gatewayBudget) {
        return {
          parts: split.parts,
          chunked: false,
          method: "whole",
          partStartsSec: [0],
          overlapSec: 0,
        };
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return splitOpaqueForServerReassembly(bytes, partBytes, name);
    }
    if (
      split.method === "whole" &&
      split.parts[0] &&
      split.parts[0].size > GATEWAY_MAX_BYTES
    ) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return splitOpaqueForServerReassembly(bytes, partBytes, name);
    }
    if (!split.parts.length) {
      throw new Error(
        "Impossible de découper cet audio. Réessayez avec WAV ou MP3 Plaud.",
      );
    }
    return {
      parts: split.parts,
      chunked: split.parts.length > 1,
      method: split.method,
      partStartsSec: split.parts.map((_, i) => i * SEGMENT_SECONDS),
      overlapSec: 0,
    };
  }
}

/** @deprecated — phone now uses server MP3 pipeline, not byte/frame split. */
export function preferByteSplit(): boolean {
  return preferServerMp3Pipeline();
}
