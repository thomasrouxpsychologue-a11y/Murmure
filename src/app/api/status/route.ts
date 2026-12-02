import { NextResponse } from "next/server";
import { hasOpenAiKey } from "../../../lib/openai";

export const runtime = "nodejs";

/** Bump when shipping UI users must not confuse with cache. */
const BUILD_ID = "no-split-25mb-wake-2026-12-02z";

export async function GET() {
  const ready = hasOpenAiKey();
  return NextResponse.json(
    {
      whisperReady: ready,
      llmReady: ready,
      buildId: BUILD_ID,
      product: "import-only",
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
