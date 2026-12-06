import { NextResponse } from "next/server";
import { hasOpenAiKey } from "../../../lib/openai";

export const runtime = "nodejs";

const BUILD_ID = "interlocuteurs-openai-only-2026-12-06a";

export async function GET() {
  const openaiReady = hasOpenAiKey();
  return NextResponse.json(
    {
      diarizeReady: openaiReady,
      whisperReady: openaiReady,
      openaiReady,
      precisionConfigured: false,
      precisionReady: false,
      setupHint: openaiReady
        ? null
        : "OPENAI_API_KEY manquante — ajoutez-la dans les secrets Cursor.",
      primaryEngine: openaiReady ? "openai" : "none",
      buildId: BUILD_ID,
      product: "diarize-only",
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
