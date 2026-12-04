import { NextResponse } from "next/server";
import { hasOpenAiKey } from "../../../lib/openai";

export const runtime = "nodejs";

const BUILD_ID = "interlocuteurs-2026-12-05a";

export async function GET() {
  const ready = hasOpenAiKey();
  return NextResponse.json(
    {
      whisperReady: ready,
      diarizeReady: ready,
      buildId: BUILD_ID,
      product: "diarize-only",
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
