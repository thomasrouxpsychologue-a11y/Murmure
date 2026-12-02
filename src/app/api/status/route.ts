import { NextResponse } from "next/server";
import { hasMegaCredentials } from "../../../lib/mega";
import { hasOpenAiKey } from "../../../lib/openai";

export const runtime = "nodejs";

/** Bump when shipping UI users must not confuse with cache. */
const BUILD_ID = "mega-import-home-2026-12-02d";

export async function GET() {
  const ready = hasOpenAiKey();
  const megaReady = hasMegaCredentials();
  const megaFolderConfigured = Boolean(process.env.MEGA_AUDIO_FOLDER?.trim());
  return NextResponse.json(
    {
      whisperReady: ready,
      llmReady: ready,
      megaReady,
      megaFolderConfigured,
      buildId: BUILD_ID,
      product: "import-only",
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
