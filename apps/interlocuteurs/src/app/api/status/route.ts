import { NextResponse } from "next/server";
import { hasOpenAiKey } from "../../../lib/openai";
import {
  hasPrecisionBackend,
  precisionBackendUrl,
} from "../../../lib/precision-client";

export const runtime = "nodejs";

const BUILD_ID = "interlocuteurs-precision-2026-12-05a";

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
  const ready = hasOpenAiKey();
  const precisionReady = await probePrecision();
  return NextResponse.json(
    {
      whisperReady: ready,
      diarizeReady: ready || precisionReady,
      precisionReady,
      buildId: BUILD_ID,
      product: "diarize-only",
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
