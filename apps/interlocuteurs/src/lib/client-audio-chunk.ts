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
  method: "none" | "wav" | "webaudio" | "mp3" | "bytes" | "whole";
  /** Absolute start (sec) of each part in the original timeline. */
  partStartsSec: number[];
  /** Overlap seconds between consecutive parts (0 if none). */
  overlapSec: number;
};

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
 * MP3/M4A/… → Web Audio → WAV 16 kHz mono (jamais de découpe brute MP3).
 * Si décodage impossible et fichier ≤ passerelle → envoi entier (ffmpeg serveur).
 */
export async function prepareClientWhisperParts(
  blob: Blob,
  fileName?: string,
  opts?: { force?: boolean; partBytes?: number; overlapSec?: number },
): Promise<ClientChunkResult> {
  const force = Boolean(opts?.force);
  const overlapSec = opts?.overlapSec ?? CHUNK_OVERLAP_SECONDS;
  let partBytes = Math.max(
    1024 * 1024,
    Math.min(opts?.partBytes ?? CHUNK_PART_BYTES, WHISPER_MAX_BYTES),
  );
  const name = fileName || (blob instanceof File ? blob.name : "audio");
  const type = blob.type || "";
  const asFile = (): File =>
    blob instanceof File
      ? blob
      : new File([blob], name || "audio.wav", {
          type: type || "application/octet-stream",
        });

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
    if (blob.size <= 1024 * 1024) {
      return {
        parts: [asFile()],
        chunked: false,
        method: "none",
        partStartsSec: [0],
        overlapSec: 0,
      };
    }
    partBytes = Math.max(1024 * 1024, Math.floor(blob.size / 2));
  } else if (blob.size <= partBytes) {
    return {
      parts: [asFile()],
      chunked: false,
      method: "none",
      partStartsSec: [0],
      overlapSec: 0,
    };
  }

  const compressed = isLikelyCompressedAudio(name, type);
  const looksWav =
    !compressed &&
    (/\.wa(?:v|ve)$/i.test(name) ||
      /wav|wave/i.test(type) ||
      (await blobLooksLikeWav(blob)));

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
  const unsplittable =
    looksMp3 ||
    isUnsplittableContainer(name, type) ||
    (Boolean(sniffedExt) && sniffedExt !== "wav");

  // Compressed (incl. MP3): always decode → PCM WAV. Never MPEG frame-slice.
  if (unsplittable || compressed) {
    try {
      return await splitViaWebAudio(blob, partBytes, overlapSec);
    } catch (decodeErr) {
      // Under gateway: ship whole file — server ffmpeg → PCM before OpenAI.
      if (blob.size <= GATEWAY_MAX_BYTES) {
        return {
          parts: [asFile()],
          chunked: false,
          method: "whole",
          partStartsSec: [0],
          overlapSec: 0,
        };
      }
      const tip =
        looksMp3 || sniffedExt === "mp3"
          ? "Impossible de décoder ce MP3 sur cet appareil (mémoire). Exportez en WAV mono 16 kHz depuis Plaud, puis réimportez."
          : decodeErr instanceof Error
            ? decodeErr.message
            : "Impossible de découper ce fichier compressé. Exportez en WAV mono 16 kHz depuis Plaud.";
      throw new Error(tip);
    }
  }

  // Fallback (unknown type): try Web Audio, then keep-whole / WAV helpers.
  try {
    return await splitViaWebAudio(blob, partBytes, overlapSec);
  } catch {
    const split = await splitAudioBlobWithoutWebAudio(blob, partBytes, name);
    if (
      split.method === "whole" &&
      split.parts[0] &&
      split.parts[0].size > GATEWAY_MAX_BYTES
    ) {
      throw new Error(
        "Impossible de découper ce fichier sous la limite passerelle. Exportez en WAV mono 16 kHz depuis Plaud.",
      );
    }
    if (!split.parts.length) {
      throw new Error(
        "Impossible de découper cet audio. Réessayez avec WAV ou MP3 Plaud.",
      );
    }
    // MP3 frame-split must never reach OpenAI — convert method note only if wav.
    if (split.method === "mp3") {
      throw new Error(
        "Découpage MP3 brut désactivé (qualité). Exportez en WAV mono 16 kHz, ou réessayez : le décodage local a échoué.",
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

/** @deprecated — Safari used to prefer byte/frame split; now always decode→WAV. */
export function preferByteSplit(): boolean {
  if (isAppleWebKit()) return true;
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /Android|Mobile|iPhone|iPad|iPod/i.test(ua);
}
