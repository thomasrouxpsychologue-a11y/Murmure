import { blobLooksLikeWav } from "./audio-file";
import {
  CLIENT_CHUNK_BYTES,
  LONG_AUDIO_SECONDS,
  REQUEST_MAX_BYTES,
  SEGMENT_SECONDS,
  UPLOAD_MAX_BYTES,
  WHISPER_CHUNK_BYTES,
} from "./audio-limits";
import { splitWavBlobToFiles } from "./wav-split";

export {
  CLIENT_CHUNK_BYTES,
  LONG_AUDIO_SECONDS,
  REQUEST_MAX_BYTES,
  UPLOAD_MAX_BYTES,
  WHISPER_CHUNK_BYTES,
};

function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

/** Encode a mono 16-bit PCM WAV slice from an AudioBuffer. */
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
  const dataSize = samples * 2;
  const ab = new ArrayBuffer(44 + dataSize);
  const view = new DataView(ab);

  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, "WAVE");
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(view, 36, "data");
  view.setUint32(40, dataSize, true);

  const channelData: Float32Array[] = [];
  for (let c = 0; c < channels; c++) {
    channelData.push(buffer.getChannelData(c));
  }

  let offset = 44;
  for (let i = 0; i < samples; i++) {
    let mixed = 0;
    for (let c = 0; c < channels; c++) {
      mixed += channelData[c]![start + i]!;
    }
    mixed /= channels;
    const s = Math.max(-1, Math.min(1, mixed));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([ab], { type: "audio/wav" });
}

/** Best-effort duration via HTMLAudioElement (Safari-friendly). */
export async function probeClientDurationSeconds(
  blob: Blob,
): Promise<number | null> {
  if (typeof window === "undefined" || typeof Audio === "undefined") return null;
  const url = URL.createObjectURL(blob);
  try {
    const audio = new Audio();
    audio.preload = "metadata";
    const duration = await new Promise<number | null>((resolve) => {
      const done = (v: number | null) => {
        audio.removeAttribute("src");
        audio.load();
        resolve(v);
      };
      audio.onloadedmetadata = () => {
        const d = audio.duration;
        done(Number.isFinite(d) && d > 0 ? d : null);
      };
      audio.onerror = () => done(null);
      setTimeout(() => done(null), 8000);
      audio.src = url;
    });
    return duration;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function shouldClientSplit(blob: Blob): Promise<boolean> {
  if (blob.size > REQUEST_MAX_BYTES) return true;
  const duration = await probeClientDurationSeconds(blob);
  if (duration != null && duration > LONG_AUDIO_SECONDS) return true;
  return false;
}

export type ClientChunkResult = {
  parts: File[];
  chunked: boolean;
  method: "none" | "wav" | "webaudio";
};

async function splitViaWebAudio(blob: Blob): Promise<ClientChunkResult> {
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
    const audio = await ctx.decodeAudioData(raw.slice(0));
    const total = audio.length;
    const rate = audio.sampleRate;
    const maxSamplesByBytes = Math.floor((REQUEST_MAX_BYTES - 44) / 2);
    const maxSamplesByTime = Math.floor(SEGMENT_SECONDS * rate);
    const windowSamples = Math.max(
      rate,
      Math.min(maxSamplesByBytes, maxSamplesByTime),
    );

    const parts: File[] = [];
    let idx = 0;
    for (let start = 0; start < total; start += windowSamples) {
      idx += 1;
      const end = Math.min(total, start + windowSamples);
      const wav = encodeWavSlice(audio, start, end);
      parts.push(
        new File([wav], `part-${String(idx).padStart(3, "0")}.wav`, {
          type: "audio/wav",
        }),
      );
    }
    if (!parts.length) {
      throw new Error("Découpage : aucune partie produite.");
    }
    return {
      parts,
      chunked: parts.length > 1,
      method: "webaudio",
    };
  } finally {
    void ctx.close().catch(() => undefined);
  }
}

/**
 * Découpe côté navigateur.
 * WAV → split RIFF par octets (fiable, pas de Web Audio).
 * Autres → Web Audio → WAV courts.
 */
export async function prepareClientWhisperParts(
  blob: Blob,
  fileName?: string,
  opts?: { force?: boolean },
): Promise<ClientChunkResult> {
  const force = Boolean(opts?.force);
  const name = fileName || (blob instanceof File ? blob.name : "audio");
  const looksWav =
    /\.wa(?:v|ve)$/i.test(name) ||
    /wav|wave/i.test(blob.type || "") ||
    (await blobLooksLikeWav(blob));

  if (!force && blob.size <= REQUEST_MAX_BYTES) {
    const duration = await probeClientDurationSeconds(blob);
    if (duration == null || duration <= LONG_AUDIO_SECONDS) {
      const file =
        blob instanceof File
          ? blob
          : new File([blob], name || "audio.wav", {
              type: blob.type || "application/octet-stream",
            });
      return { parts: [file], chunked: false, method: "none" };
    }
  }

  // Prefer byte-split for WAV — avoids OOM / decode failures on gros fichiers.
  if (looksWav) {
    const parts = await splitWavBlobToFiles(blob, REQUEST_MAX_BYTES);
    return { parts, chunked: parts.length > 1, method: "wav" };
  }

  return splitViaWebAudio(blob);
}
