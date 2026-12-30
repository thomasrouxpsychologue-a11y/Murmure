import { NextResponse } from "next/server";
import { hasOpenAiKey } from "../../../lib/openai";

export const runtime = "nodejs";

/** Bump when shipping UI users must not confuse with cache. */
const BUILD_ID = "depuis-interlocuteurs-2026-12-30f";

export async function GET() {
  const ready = hasOpenAiKey();
  return NextResponse.json(
    {
      /** Legacy field — always false: Whisper lives in Interlocuteurs. */
      whisperReady: false,
      llmReady: ready,
      buildId: BUILD_ID,
      product: "texte-seul",
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
