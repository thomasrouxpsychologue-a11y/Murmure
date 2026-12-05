import { NextResponse } from "next/server";
import { hasOpenAiKey } from "../../../lib/openai";
import {
  hasPrecisionBackend,
  precisionBackendUrl,
} from "../../../lib/precision-client";

export const runtime = "nodejs";

const BUILD_ID = "interlocuteurs-precision-primary-2026-12-05b";

async function probePrecision(): Promise<boolean> {
  if (!hasPrecisionBackend()) return false;
  const base = precisionBackendUrl();
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1500);
    try {
      const res = await fetch(`${base}/health`, {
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

export async function GET() {
  const openaiReady = hasOpenAiKey();
  const precisionReady = await probePrecision();
  return NextResponse.json(
    {
      /** Primary readiness = precision sidecar. */
      diarizeReady: precisionReady,
      whisperReady: openaiReady,
      openaiReady,
      precisionReady,
      primaryEngine: "pyannote-whisperx",
      buildId: BUILD_ID,
      product: "diarize-only",
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
