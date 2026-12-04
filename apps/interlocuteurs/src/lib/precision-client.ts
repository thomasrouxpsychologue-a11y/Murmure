/**
 * Optional local pyannote / WhisperX-style precision backend.
 * Set DIARIZE_PRECISION_URL (e.g. http://127.0.0.1:8090) to enable.
 */

import type { RawDiarizedSegment } from "./diarization-types";

export function precisionBackendUrl(): string {
  return (process.env.DIARIZE_PRECISION_URL || "").trim().replace(/\/$/, "");
}

export function hasPrecisionBackend(): boolean {
  return Boolean(precisionBackendUrl());
}

export type PrecisionDiarizeResponse = {
  segments: RawDiarizedSegment[];
  method?: string;
  detail?: string;
};

/**
 * Forward audio bytes to the local precision sidecar.
 * The sidecar runs pyannote speaker-diarization + Whisper alignment.
 */
export async function precisionDiarizeAudio(
  file: File,
): Promise<PrecisionDiarizeResponse> {
  const base = precisionBackendUrl();
  if (!base) {
    throw new Error("DIARIZE_PRECISION_URL manquante");
  }

  const form = new FormData();
  form.append("audio", file, file.name || "audio.wav");

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 600_000);
  let res: Response;
  try {
    res = await fetch(`${base}/diarize`, {
      method: "POST",
      body: form,
      signal: ac.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("Pipeline précision timeout.");
    }
    throw new Error(
      `Pipeline précision injoignable: ${err instanceof Error ? err.message : "échec"}`,
    );
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `Pipeline précision ${res.status}: ${detail.slice(0, 280)}`,
    );
  }

  const data = (await res.json()) as {
    segments?: RawDiarizedSegment[];
    method?: string;
    detail?: string;
  };

  return {
    segments: data.segments ?? [],
    method: data.method || "pyannote-whisperx",
    detail: data.detail,
  };
}
