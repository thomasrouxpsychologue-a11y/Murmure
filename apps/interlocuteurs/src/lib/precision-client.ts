/**
 * Optional pyannote / WhisperX-style precision backend (desktop path).
 * Requires DIARIZE_PRECISION_URL + DIARIZE_PRECISION_TOKEN (shared secret).
 * Sidecar code lives in services/interlocuteurs-precision-sidecar (not published).
 */

import { OPENAI_CALL_TIMEOUT_MS } from "./audio-limits";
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
  timeoutMs = OPENAI_CALL_TIMEOUT_MS,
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
  const timer = setTimeout(() => ac.abort(), Math.max(1, timeoutMs));
  let status: number;
  let body: string;
  try {
    const res = await fetch(`${base}/diarize`, {
      method: "POST",
      headers: precisionAuthHeaders(),
      body: form,
      signal: ac.signal,
    });
    status = res.status;
    body = await res.text();
  } catch (err) {
    if (ac.signal.aborted) {
      throw new Error("Pipeline précision timeout.");
    }
    throw new Error(
      `Pipeline précision injoignable: ${err instanceof Error ? err.message : "échec"}`,
    );
  } finally {
    clearTimeout(timer);
  }

  if (status < 200 || status >= 300) {
    throw new Error(
      `Pipeline précision ${status}: ${body.slice(0, 280)}`,
    );
  }

  const data = JSON.parse(body) as {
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
