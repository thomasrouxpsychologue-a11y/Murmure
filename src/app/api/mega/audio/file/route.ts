import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../../../cursor/identity";
import {
  closeMega,
  downloadMegaAudio,
  hasMegaCredentials,
  openMegaStorage,
} from "../../../../../lib/mega";
import { rateLimit } from "../../../../../lib/openai";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;

  if (!rateLimit(`mega-audio-file:${identity.sub}`, 15)) {
    return NextResponse.json(
      { error: "Trop de téléchargements. Réessayez dans une minute." },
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

  const nodeId = new URL(request.url).searchParams.get("id")?.trim();
  if (!nodeId) {
    return NextResponse.json({ error: "Identifiant fichier manquant." }, { status: 400 });
  }

  let storage;
  try {
    storage = await openMegaStorage();
    const { name, mimeType, buffer } = await downloadMegaAudio(storage, nodeId);
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "content-type": mimeType,
        "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
        "cache-control": "private, no-store",
        "x-murmure-filename": encodeURIComponent(name),
      },
    });
  } catch (err) {
    console.error("mega audio download failed", err instanceof Error ? err.message : "unknown");
    const msg = err instanceof Error ? err.message : "";
    const readable =
      msg.includes("introuvable") ||
      msg.includes("volumineux") ||
      msg.includes("reconnu") ||
      msg.includes("autorisé") ||
      msg.includes("Connexion MEGA") ||
      msg.includes("refus")
        ? msg
        : "Téléchargement MEGA impossible (login, fichier ou réseau).";
    return NextResponse.json({ error: readable }, { status: 502 });
  } finally {
    if (storage) await closeMega(storage);
  }
}
