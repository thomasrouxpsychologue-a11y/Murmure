import { NextResponse } from "next/server";
import { hasMegaCredentials } from "../../../lib/mega";
import { hasOpenAiKey } from "../../../lib/openai";

export const runtime = "nodejs";

export async function GET() {
  const ready = hasOpenAiKey();
  return NextResponse.json(
    {
      whisperReady: ready,
      llmReady: ready,
      megaReady: hasMegaCredentials(),
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
