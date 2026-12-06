/**
 * Optional pyannote / WhisperX-style precision backend (desktop path).
 * Requires DIARIZE_PRECISION_URL + DIARIZE_PRECISION_TOKEN (shared secret).
 * Sidecar code lives in services/interlocuteurs-precision-sidecar (not published).
 */

import type { RawDiarizedSegment } from "./diarization-types";

export function precisionBackendUrl(): string {
  return (process.env.DIARIZE_PRECISION_URL || "").trim().replace(/\/$/, "");
}

export function precisionBackendToken(): string {
  return (process.env.DIARIZE_PRECISION_TOKEN || "").trim();
}

/** URL + shared secret must both be set before the Next app calls the sidecar. */
export function hasPrecisionBackend(): boolean {
  return Boolean(precisionBackendUrl() && precisionBackendToken());
}

export function precisionUrlConfigured(): boolean {
  return Boolean(precisionBackendUrl());
}

export function precisionTokenConfigured(): boolean {
  return Boolean(precisionBackendToken());
}

/** Authorization headers for /health and /diarize. */
export function precisionAuthHeaders(): HeadersInit {
  const token = precisionBackendToken();
  if (!token) return {};
  return {
    Authorization: `Bearer ${token}`,
  };
}

export type PrecisionDiarizeResponse = {
  segments: RawDiarizedSegment[];
  method?: string;
  detail?: string;
};

/**
 * Forward audio bytes to the precision sidecar (server-side only).
 * The sidecar runs pyannote speaker-diarization + Whisper alignment.
 */
export async function precisionDiarizeAudio(
  file: File,
): Promise<PrecisionDiarizeResponse> {
  const base = precisionBackendUrl();
  const token = precisionBackendToken();
  if (!base) {
    throw new Error("DIARIZE_PRECISION_URL manquante");
  }
  if (!token) {
    throw new Error("DIARIZE_PRECISION_TOKEN manquant");
  }

  const form = new FormData();
  form.append("audio", file, file.name || "audio.wav");

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 600_000);
  let res: Response;
  try {
    res = await fetch(`${base}/diarize`, {
      method: "POST",
      headers: precisionAuthHeaders(),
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
