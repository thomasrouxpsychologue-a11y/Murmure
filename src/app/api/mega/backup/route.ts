import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../../cursor/identity";
import {
  buildBackup,
  closeMega,
  openMegaStorage,
  uploadBackup,
} from "../../../../lib/mega";
import { credsForMegaRequest } from "../../../../lib/mega-request";
import { rateLimit } from "../../../../lib/openai";
import type { DiaryEntry } from "../../../../lib/types";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;

  if (!rateLimit(`mega-backup:${identity.sub}`, 10)) {
    return NextResponse.json(
      { error: "Trop de sauvegardes. Réessayez dans une minute." },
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

  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > 1_500_000) {
    return NextResponse.json(
      { error: "Sauvegarde trop volumineuse (max ~1,5 Mo)." },
      { status: 413 },
    );
  }

  let body: { entries?: DiaryEntry[] };
  try {
    body = (await request.json()) as { entries?: DiaryEntry[] };
  } catch {
    return NextResponse.json({ error: "JSON invalide." }, { status: 400 });
  }

  if (!Array.isArray(body.entries)) {
    return NextResponse.json({ error: "Liste d’entrées manquante." }, { status: 400 });
  }
  if (body.entries.length > 500) {
    return NextResponse.json(
      { error: "Trop d’entrées dans une sauvegarde (max 500)." },
      { status: 413 },
    );
  }

  const backup = buildBackup(body.entries, identity.sub);
  let storage;
  try {
    storage = await openMegaStorage(creds);
    const result = await uploadBackup(storage, backup, identity.sub);
    return NextResponse.json(
      {
        ok: true,
        folder: result.folder,
        name: result.name,
        bytes: result.bytes,
        count: backup.entries.length,
        message: `Sauvegarde envoyée sur MEGA (${result.folder} / ${result.name}).`,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (err) {
    console.error("mega backup failed", err instanceof Error ? err.message : "unknown");
    return NextResponse.json(
      { error: "Échec de la sauvegarde MEGA. Vérifiez l’e-mail et le mot de passe." },
      { status: 502 },
    );
  } finally {
    if (storage) await closeMega(storage);
  }
}
