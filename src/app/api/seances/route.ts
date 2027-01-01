import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import {
  loadSeanceSplit,
  parseSeanceRanges,
  readAudioPiece,
  splitAudioBySeance,
} from "../../../lib/seance-audio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_STORE = { "cache-control": "private, no-store" };

function jsonError(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

async function viewer(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;
  return identity;
}

export async function GET(request: Request) {
  const identity = await viewer(request);
  if (identity instanceof Response) return identity;

  const url = new URL(request.url);
  const id = url.searchParams.get("id") || "";
  const piece = url.searchParams.get("piece");
  if (piece) {
    const file = readAudioPiece(id, piece);
    if (!file) return jsonError("Morceau audio introuvable.", 404);
    return new Response(new Uint8Array(file.bytes), {
      status: 200,
      headers: {
        ...NO_STORE,
        "Content-Type": file.contentType,
        "Content-Disposition": `attachment; filename="${file.fileName}"`,
      },
    });
  }
  const split = loadSeanceSplit(id);
  if (!split) return jsonError("Découpage introuvable.", 404);
  return NextResponse.json({ split }, { headers: NO_STORE });
}

export async function POST(request: Request) {
  const identity = await viewer(request);
  if (identity instanceof Response) return identity;

  try {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return jsonError("Fichier manquant (champ « file »).", 400);
    }
    const original = Buffer.from(await file.arrayBuffer());
    const decoded = form.get("decodedWav");
    const decodedWav =
      decoded instanceof File ? Buffer.from(await decoded.arrayBuffer()) : undefined;
    const seances = parseSeanceRanges(form.get("seances"));
    const split = splitAudioBySeance({
      fileName: file.name || "enregistrement.wav",
      original,
      seances,
      decodedWav,
    });
    return NextResponse.json({ split }, { headers: NO_STORE });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Le découpage par séance a échoué.";
    const client =
      message.includes("manquant") ||
      message.includes("vide") ||
      message.includes("séance") ||
      message.includes("bornes") ||
      message.includes("Format") ||
      message.includes("WAV") ||
      message.includes("volumineux") ||
      message.includes("illisibles") ||
      message.includes("Trop de");
    return jsonError(message, client ? 400 : 500);
  }
}
