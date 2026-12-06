import {
  blobLooksLikeWav,
  isAppleWebKit,
  isContainerAudioExt,
  sniffAudioExt,
} from "./audio-file";
import {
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

/** MP3/M4A/ogg/webm/… — Safari must not decode long MP3 via Web Audio (OOM). */
export function isLikelyCompressedAudio(name: string, type: string): boolean {
  return (
    /\.(mp3|mpeg|m4a|mp4|aac|alac|ogg|opus|webm|flac|caf)$/i.test(name) ||
    /mpeg|mp3|mp4|m4a|aac|alac|ogg|opus|webm|flac|caf/i.test(type)
  );
}

/** Containers that cannot be frame/byte-split safely (need decode or whole upload). */
export function isUnsplittableContainer(name: string, type: string): boolean {
  const ext = (name.match(/\.([a-z0-9]{1,5})$/i)?.[1] || "").toLowerCase();
  if (isContainerAudioExt(ext)) return true;
  return /m4a|mp4|aac|alac|flac|ogg|opus|webm|caf/i.test(type);
}

/** Split whenever the file is larger than one safe piece (~2 Mo). */
export async function shouldClientSplit(blob: Blob): Promise<boolean> {
  return blob.size > SPLIT_THRESHOLD_BYTES;
}

export type ClientChunkResult = {
  parts: File[];
  chunked: boolean;
  method: "none" | "wav" | "webaudio" | "mp3" | "bytes" | "whole";
};

/**
 * Prefer byte/frame split (no decode).
 * Required on Safari / WebKit; also on phone UA to avoid Web Audio OOM
 * on long Plaud MP3s (Chrome Android / in-app browsers).
 */
function preferByteSplit(): boolean {
  if (isAppleWebKit()) return true;
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /Android|Mobile|iPhone|iPad|iPod/i.test(ua);
}

/**
 * Decode compressed audio (mp3/m4a/…) via Web Audio, emit ~partBytes WAV
 * slices at 16 kHz mono (Whisper-friendly, Safari-safer than native rate).
 */
async function splitViaWebAudio(
  blob: Blob,
  partBytes: number,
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
        "Impossible de décoder cet audio pour le découpage. Réessayez avec un autre fichier, ou un export plus court.",
      );
    }

    // Bytes of PCM at 16 kHz mono 16-bit → samples per part.
    const maxOutSamples = Math.max(
      TARGET_RATE, // ≥ 1 s
      Math.floor((partBytes - 44) / 2),
    );
    // Also cap by wall-clock so a part stays Whisper-friendly.
    const maxByTime = Math.floor(
      Math.min(SEGMENT_SECONDS, 90) * TARGET_RATE,
    );
    const windowOut = Math.min(maxOutSamples, maxByTime);

    // Source-sample step corresponding to windowOut at 16 kHz.
    const srcWindow = Math.max(
      audio.sampleRate,
      Math.round((windowOut * audio.sampleRate) / TARGET_RATE),
    );

    const parts: File[] = [];
    for (let start = 0; start < audio.length; start += srcWindow) {
      const end = Math.min(audio.length, start + srcWindow);
      const pcm = mixdownResampleTo16k(audio, start, end);
      const wav = encodeMonoPcmWav(pcm, TARGET_RATE);
      // If a slice still exceeds budget (edge), split further by samples.
      if (wav.size > partBytes && pcm.length > TARGET_RATE) {
        const subBudget = Math.max(
          TARGET_RATE,
          Math.floor((partBytes - 44) / 2),
        );
        for (let s = 0; s < pcm.length; s += subBudget) {
          const slice = pcm.subarray(s, Math.min(pcm.length, s + subBudget));
          const sub = encodeMonoPcmWav(slice, TARGET_RATE);
          parts.push(
            new File([sub], `part-${String(parts.length + 1).padStart(3, "0")}.wav`, {
              type: "audio/wav",
            }),
          );
        }
      } else {
        parts.push(
          new File([wav], `part-${String(parts.length + 1).padStart(3, "0")}.wav`, {
            type: "audio/wav",
          }),
        );
      }
    }

    if (!parts.length) {
      throw new Error("Découpage : aucune partie produite.");
    }
    // Renumber after possible sub-splits.
    const numbered = parts.map(
      (f, i) =>
        new File([f], `part-${String(i + 1).padStart(3, "0")}.wav`, {
          type: "audio/wav",
        }),
    );
    return {
      parts: numbered,
      chunked: numbered.length > 1,
      method: "webaudio",
    };
  } finally {
    void ctx.close().catch(() => undefined);
  }
}

/**
 * Découpe systématiquement dès que le fichier dépasse une part (~2 Mo).
 * WAV PCM → découpe RIFF ; MP3 → frame split ; M4A/ALAC/FLAC/… → whole if
 * under gateway, else Web Audio → WAV 16 kHz (never raw byte slices).
 * `force: true` (retry 413) réduit encore la taille de part si besoin.
 */
export async function prepareClientWhisperParts(
  blob: Blob,
  fileName?: string,
  opts?: { force?: boolean; partBytes?: number },
): Promise<ClientChunkResult> {
  const force = Boolean(opts?.force);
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

  // One shot only when already smaller than (or equal to) a safe part.
  if (blob.size <= partBytes && !force) {
    return { parts: [asFile()], chunked: false, method: "none" };
  }

  // Force after 413: shrink budget so we actually get ≥ 2 parts.
  if (force && blob.size <= partBytes) {
    if (blob.size <= 1024 * 1024) {
      return { parts: [asFile()], chunked: false, method: "none" };
    }
    partBytes = Math.max(1024 * 1024, Math.floor(blob.size / 2));
  } else if (blob.size <= partBytes) {
    return { parts: [asFile()], chunked: false, method: "none" };
  }

  const compressed = isLikelyCompressedAudio(name, type);
  // Never treat MP3/M4A as WAV even if sniff fails oddly — use Web Audio.
  const looksWav =
    !compressed &&
    (/\.wa(?:v|ve)$/i.test(name) ||
      /wav|wave/i.test(type) ||
      (await blobLooksLikeWav(blob)));

  if (looksWav) {
    const parts = await splitWavBlobToFiles(blob, partBytes);
    return { parts, chunked: parts.length > 1, method: "wav" };
  }

  let sniffedExt = "";
  try {
    const head = await blob.slice(0, 16).arrayBuffer();
    sniffedExt = sniffAudioExt(head);
  } catch {
    sniffedExt = "";
  }
  const unsplittable =
    isUnsplittableContainer(name, type) ||
    (Boolean(sniffedExt) && sniffedExt !== "wav" && sniffedExt !== "mp3");

  // Safari: MP3 → MPEG frame split (no Web Audio OOM).
  // Containers (m4a/ALAC/FLAC…) → never raw-slice; decode→PCM when over budget.
  const useByteSplit = preferByteSplit() || opts?.force === true;
  if (useByteSplit && !unsplittable) {
    const split = await splitAudioBlobWithoutWebAudio(blob, partBytes, name);
    if (
      split.method === "whole" &&
      split.parts[0] &&
      split.parts[0].size > partBytes
    ) {
      // Container returned whole but still over budget → must decode.
      try {
        return await splitViaWebAudio(blob, partBytes);
      } catch {
        throw new Error(
          "Fichier compressé trop volumineux pour le découpage local. Réessayez avec un export plus court, ou WAV/MP3.",
        );
      }
    }
    return {
      parts: split.parts,
      chunked: split.parts.length > 1,
      method: split.method,
    };
  }

  // Unsplittable over budget (or desktop): Web Audio → PCM WAV parts.
  try {
    return await splitViaWebAudio(blob, partBytes);
  } catch {
    const split = await splitAudioBlobWithoutWebAudio(blob, partBytes, name);
    if (split.method === "whole" && split.parts[0] && split.parts[0].size > GATEWAY_MAX_BYTES) {
      throw new Error(
        "Impossible de découper ce fichier compressé sous la limite passerelle. Utilisez WAV ou MP3, ou un fichier plus court.",
      );
    }
    if (!split.parts.length) {
      throw new Error(
        "Impossible de découper cet audio. Réessayez avec WAV, MP3, M4A ou FLAC.",
      );
    }
    return {
      parts: split.parts,
      chunked: split.parts.length > 1,
      method: split.method,
    };
  }
}
