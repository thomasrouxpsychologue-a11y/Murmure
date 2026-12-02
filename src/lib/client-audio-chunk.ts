import {
  SEGMENT_SECONDS,
  UPLOAD_MAX_BYTES,
  WHISPER_CHUNK_BYTES,
} from "./audio-limits";

export { UPLOAD_MAX_BYTES, WHISPER_CHUNK_BYTES };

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

export type ClientChunkResult = {
  parts: File[];
  chunked: boolean;
  method: "none" | "webaudio";
};

/**
 * Découpe côté navigateur via Web Audio → WAV.
 * Utile quand le fichier dépasse la limite Whisper et que le serveur n’a pas ffmpeg.
 */
export async function prepareClientWhisperParts(
  blob: Blob,
  fileName?: string,
): Promise<ClientChunkResult> {
  if (blob.size <= WHISPER_CHUNK_BYTES) {
    const name = fileName || (blob instanceof File ? blob.name : "audio");
    const file =
      blob instanceof File
        ? blob
        : new File([blob], name || "audio.wav", {
            type: blob.type || "application/octet-stream",
          });
    return { parts: [file], chunked: false, method: "none" };
  }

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
    // ~16-bit mono ≈ 2 bytes/sample — keep under WHISPER_CHUNK_BYTES
    const maxSamplesByBytes = Math.floor((WHISPER_CHUNK_BYTES - 44) / 2);
    const maxSamplesByTime = Math.floor(SEGMENT_SECONDS * rate);
    const windowSamples = Math.max(
      rate, // at least 1s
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
