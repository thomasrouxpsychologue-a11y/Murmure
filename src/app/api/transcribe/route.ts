import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { toWhisperFile } from "../../../lib/audio-file";
import {
  hasOpenAiKey,
  maxAudioBytes,
  rateLimit,
  whisperTranscribe,
} from "../../../lib/openai";

export const runtime = "nodejs";

const DEMO_TEXT =
  "[Mode démo] Ajoutez la clé secrète OPENAI_API_KEY dans les Secrets Cursor de l’application pour activer la vraie transcription Whisper. Cette entrée de journal a été enregistrée comme placeholder.";

export async function POST(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;

  if (!rateLimit(`transcribe:${identity.sub}`)) {
    return NextResponse.json(
      { error: "Trop de requêtes. Réessayez dans une minute." },
      { status: 429 },
    );
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ error: "Formulaire audio invalide." }, { status: 400 });
  }

  const raw = form.get("audio");
  if (!(raw instanceof Blob) || raw.size === 0) {
    return NextResponse.json({ error: "Fichier audio manquant." }, { status: 400 });
  }
  if (raw.size > maxAudioBytes()) {
    return NextResponse.json(
      { error: "Fichier trop volumineux (max ~24 Mo)." },
      { status: 413 },
    );
  }

  // Never validate / reject on original filename — normalize for Whisper.
  let headerName: string | null = null;
  const encoded = request.headers.get("x-murmure-filename");
  if (encoded) {
    try {
      headerName = decodeURIComponent(encoded);
    } catch {
      headerName = encoded;
    }
  }
  const originalName =
    headerName ||
    (raw instanceof File && raw.name ? raw.name : null) ||
    "audio";
  const file = toWhisperFile(raw, originalName);

  if (!hasOpenAiKey()) {
    return NextResponse.json(
      {
        text: DEMO_TEXT,
        demoMode: true,
        message:
          "Transcription en mode démo : OPENAI_API_KEY n’est pas configurée. L’entrée est tout de même sauvegardée.",
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  }

  try {
    const text = await whisperTranscribe(file);
    return NextResponse.json(
      {
        text: text || "(aucun texte détecté)",
        demoMode: false,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : "unknown";
    console.error("transcribe failed", detail);
    const hint =
      /format|unsupported|invalid|pattern|codec|wav|audio/i.test(detail)
        ? "Format audio non pris en charge ou fichier corrompu. Réessayez en mp3 / m4a / wav."
        : "Échec de la transcription. Réessayez plus tard.";
    return NextResponse.json({ error: hint }, { status: 502 });
  }
}
