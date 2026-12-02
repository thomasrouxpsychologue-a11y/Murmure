import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../../cursor/identity";
import {
  closeMega,
  downloadLatestBackup,
  openMegaStorage,
} from "../../../../lib/mega";
import { credsForMegaRequest } from "../../../../lib/mega-request";
import { rateLimit } from "../../../../lib/openai";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;

  if (!rateLimit(`mega-restore:${identity.sub}`, 10)) {
    return NextResponse.json(
      { error: "Trop de restaurations. Réessayez dans une minute." },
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

  let storage;
  try {
    storage = await openMegaStorage(creds);
    const { name, backup } = await downloadLatestBackup(storage, identity.sub);
    return NextResponse.json(
      {
        ok: true,
        name,
        exportedAt: backup.exportedAt,
        entries: backup.entries,
        count: backup.entries.length,
        message: `Restauration depuis ${name} (${backup.entries.length} notes).`,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (err) {
    console.error("mega restore failed", err instanceof Error ? err.message : "unknown");
    const msg = err instanceof Error ? err.message : "";
    const friendly =
      msg.includes("Aucune") ||
      msg.includes("dossier") ||
      msg.includes("autre compte") ||
      msg.includes("propriétaire")
        ? msg
        : "Échec de la restauration MEGA. Vérifiez les identifiants ou l’existence d’une sauvegarde.";
    return NextResponse.json({ error: friendly }, { status: 502 });
  } finally {
    if (storage) await closeMega(storage);
  }
}
