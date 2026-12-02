import { NextResponse } from "next/server";
import { hasMegaCredentials } from "../../../lib/mega";
import { hasOpenAiKey } from "../../../lib/openai";

export const runtime = "nodejs";

/** Bump when shipping UI users must not confuse with cache. */
const BUILD_ID = "mega-restored-connect-2026-12-02i";

export async function GET() {
  const ready = hasOpenAiKey();
  const megaConfigured = hasMegaCredentials();
  const megaFolderConfigured = Boolean(process.env.MEGA_AUDIO_FOLDER?.trim());
  return NextResponse.json(
    {
      whisperReady: ready,
      llmReady: ready,
      /** Secrets present only — real session checked via /api/mega/status. */
      megaConfigured,
      /**
       * Do NOT treat env presence as a live MEGA session.
       * Kept false here so the UI never says « connecté » before a probe.
       */
      megaReady: false,
      megaFolderConfigured,
      buildId: BUILD_ID,
      product: "import-only",
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
