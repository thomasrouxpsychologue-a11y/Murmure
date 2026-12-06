import { NextResponse } from "next/server";
import { hasOpenAiKey } from "../../../lib/openai";
import {
  hasPrecisionBackend,
  precisionAuthHeaders,
  precisionBackendUrl,
  precisionTokenConfigured,
  precisionUrlConfigured,
} from "../../../lib/precision-client";

export const runtime = "nodejs";

const BUILD_ID = "interlocuteurs-mobile-safari-bytechunk-2026-12-06c";

async function probePrecision(): Promise<boolean> {
  if (!hasPrecisionBackend()) return false;
  const base = precisionBackendUrl();
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1500);
    try {
      const res = await fetch(`${base}/health`, {
        headers: precisionAuthHeaders(),
        signal: ac.signal,
        cache: "no-store",
      });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

function precisionSetupHint(
  configured: boolean,
  ready: boolean,
): string | null {
  if (ready) return null;
  if (!configured) {
    return (
      "Précision (desktop) : liez DIARIZE_PRECISION_URL et DIARIZE_PRECISION_TOKEN " +
      "dans les secrets Cursor quand le sidecar GPU sera prêt. " +
      "HF_TOKEN + ffmpeg restent sur la machine sidecar. " +
      "En attendant, OpenAI reste le secours."
    );
  }
  return (
    "Sidecar précision configuré mais non joignable : démarrez le service GPU " +
    "(HF_TOKEN, DIARIZE_PRECISION_TOKEN, ffmpeg) et vérifiez URL + token " +
    "(tunnel / HTTPS public). OpenAI reste utilisable."
  );
}

export async function GET() {
  const openaiReady = hasOpenAiKey();
  const precisionUrlSet = precisionUrlConfigured();
  const precisionTokenSet = precisionTokenConfigured();
  const precisionConfigured = hasPrecisionBackend();
  const precisionReady = await probePrecision();
  // Phone uses setupHint only — never put DIARIZE_PRECISION / GPU noise here.
  const setupHint = openaiReady
    ? null
    : "OPENAI_API_KEY manquante — ajoutez-la dans les secrets Cursor.";
  const precisionHint = precisionSetupHint(precisionConfigured, precisionReady);
  return NextResponse.json(
    {
      diarizeReady: precisionReady || openaiReady,
      whisperReady: openaiReady,
      openaiReady,
      precisionUrlSet,
      precisionTokenSet,
      precisionConfigured,
      precisionReady,
      setupHint,
      precisionSetupHint: precisionHint,
      primaryEngine: precisionReady
        ? "pyannote-whisperx"
        : openaiReady
          ? "openai"
          : "none",
      buildId: BUILD_ID,
      product: "diarize-only",
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
