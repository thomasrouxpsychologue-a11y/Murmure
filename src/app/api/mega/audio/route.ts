import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../../cursor/identity";
import {
  closeMega,
  hasMegaCredentials,
  listMegaAudio,
  openMegaStorage,
} from "../../../../lib/mega";
import { rateLimit } from "../../../../lib/openai";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;

  if (!rateLimit(`mega-audio-list:${identity.sub}`, 20)) {
    return NextResponse.json(
      { error: "Trop de requêtes. Réessayez dans une minute." },
      { status: 429 },
    );
  }

  if (!hasMegaCredentials()) {
    return NextResponse.json(
      {
        error:
          "MEGA non configuré. Ajoutez MEGA_EMAIL et MEGA_PASSWORD dans les Secrets Cursor.",
      },
      { status: 503 },
    );
  }

  const from = new URL(request.url).searchParams.get("from")?.trim().toLowerCase();
  // Default root: list/import without navigating MEGA folders or requiring MEGA_AUDIO_FOLDER.
  const scope = from === "folder" ? "folder" : "root";

  let storage;
  try {
    storage = await openMegaStorage();
    const { folder, files, warning } = await listMegaAudio(storage, 250, { scope });
    return NextResponse.json(
      {
        folder,
        files,
        count: files.length,
        warning: warning ?? null,
        scope,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (err) {
    console.error("mega audio list failed", err instanceof Error ? err.message : "unknown");
    const msg = err instanceof Error ? err.message : "";
    const readable =
      /Login MEGA|2FA|Réseau MEGA|Secrets Cursor|bloqué|manquants|Dossier|trop long|délai/i.test(
        msg,
      )
        ? msg
        : "Impossible de lister les audios MEGA (login ou réseau). Vérifiez MEGA_EMAIL / MEGA_PASSWORD dans Secrets Cursor.";
    return NextResponse.json({ error: readable }, { status: 502 });
  } finally {
    if (storage) await closeMega(storage);
  }
}
