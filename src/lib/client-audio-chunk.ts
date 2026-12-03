import { blobLooksLikeWav } from "./audio-file";
import {
  CHUNK_PART_BYTES,
  CHUNK_RETRY_BYTES,
  CLIENT_CHUNK_BYTES,
  REQUEST_MAX_BYTES,
  SEGMENT_SECONDS,
  SPLIT_THRESHOLD_BYTES,
  UPLOAD_MAX_BYTES,
  WHISPER_CHUNK_BYTES,
  WHISPER_MAX_BYTES,
} from "./audio-limits";
import { splitWavBlobToFiles } from "./wav-split";

export {
  CHUNK_PART_BYTES,
  CHUNK_RETRY_BYTES,
  CLIENT_CHUNK_BYTES,
  REQUEST_MAX_BYTES,
  SPLIT_THRESHOLD_BYTES,
  UPLOAD_MAX_BYTES,
  WHISPER_CHUNK_BYTES,
  WHISPER_MAX_BYTES,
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

/** Split whenever the file is larger than one safe piece (~4 Mo). */
export async function shouldClientSplit(blob: Blob): Promise<boolean> {
  return blob.size > SPLIT_THRESHOLD_BYTES;
}

export type ClientChunkResult = {
  parts: File[];
  chunked: boolean;
  method: "none" | "wav" | "webaudio";
};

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
    const audio = await ctx.decodeAudioData(raw.slice(0));
    const total = audio.length;
    const rate = audio.sampleRate;
    const maxSamplesByBytes = Math.floor((partBytes - 44) / 2);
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
 * Découpe systématiquement dès que le fichier dépasse une part (~4 Mo).
 * `force: true` (retry 413) réduit encore la taille de part si besoin.
 * Les tout petits fichiers (≤ taille de part) restent en un seul envoi.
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
  const asFile = (): File =>
    blob instanceof File
      ? blob
      : new File([blob], name || "audio.wav", {
          type: blob.type || "application/octet-stream",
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

  const looksWav =
    /\.wa(?:v|ve)$/i.test(name) ||
    /wav|wave/i.test(blob.type || "") ||
    (await blobLooksLikeWav(blob));

  if (looksWav) {
    const parts = await splitWavBlobToFiles(blob, partBytes);
    return { parts, chunked: parts.length > 1, method: "wav" };
  }

  return splitViaWebAudio(blob, partBytes);
}
