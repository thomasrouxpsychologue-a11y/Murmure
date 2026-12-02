import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../../cursor/identity";
import { closeMega, listMegaAudio, openMegaStorage } from "../../../../lib/mega";
import { credsForMegaRequest } from "../../../../lib/mega-request";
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

  const creds = credsForMegaRequest(request);
  if (!creds) {
    return NextResponse.json(
      {
        error:
          "MEGA non configuré. Enregistrez e-mail et mot de passe dans Paramètres (Compte).",
      },
      { status: 503 },
    );
  }

  const from = new URL(request.url).searchParams.get("from")?.trim().toLowerCase();
  const scope = from === "folder" ? "folder" : "root";

  let storage;
  try {
    storage = await openMegaStorage(creds);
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
      /Login MEGA|2FA|Réseau MEGA|Secrets Cursor|Paramètres|bloqué|manquants|Dossier|trop long|délai|Identifiants/i.test(
        msg,
      )
        ? msg
        : "Impossible de lister les audios MEGA (login ou réseau). Vérifiez e-mail et mot de passe MEGA.";
    return NextResponse.json({ error: readable }, { status: 502 });
  } finally {
    if (storage) await closeMega(storage);
  }
}
