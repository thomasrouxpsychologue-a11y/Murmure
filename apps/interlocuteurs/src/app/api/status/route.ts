import { NextResponse } from "next/server";
import { hasOpenAiKey } from "../../../lib/openai";
import {
  hasPrecisionBackend,
  precisionAuthHeaders,
  precisionBackendUrl,
} from "../../../lib/precision-client";

export const runtime = "nodejs";

const BUILD_ID = "interlocuteurs-sidecar-auth-2026-12-06a";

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
      "Précision non configurée : Cursor hosting n’exécute pas le GPU pyannote. " +
      "Ajoutez DIARIZE_PRECISION_URL et DIARIZE_PRECISION_TOKEN (même secret que le sidecar) " +
      "dans les secrets Cursor. HF_TOKEN + ffmpeg restent sur la machine GPU — pas dans l’app Next."
    );
  }
  return (
    "Sidecar précision configuré mais non joignable : démarrez le service GPU " +
    "(HF_TOKEN, DIARIZE_PRECISION_TOKEN, ffmpeg) et vérifiez que l’URL + token " +
    "correspondent (tunnel / HTTPS public)."
  );
}

export async function GET() {
  const openaiReady = hasOpenAiKey();
  const precisionConfigured = hasPrecisionBackend();
  const precisionReady = await probePrecision();
  const setupHint = precisionSetupHint(precisionConfigured, precisionReady);
  return NextResponse.json(
    {
      /** Any usable engine (precision preferred when up). */
      diarizeReady: precisionReady || openaiReady,
      whisperReady: openaiReady,
      openaiReady,
      precisionConfigured,
      precisionReady,
      setupHint,
      primaryEngine: precisionReady ? "pyannote-whisperx" : "openai",
      buildId: BUILD_ID,
      product: "diarize-only",
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
