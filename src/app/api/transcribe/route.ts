import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { materializeAudioFile } from "../../../lib/audio-file";
import {
  hasOpenAiKey,
  maxAudioBytes,
  rateLimit,
  whisperTranscribe,
} from "../../../lib/openai";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Allow Whisper on longer Plaud / phone recordings. */
export const maxDuration = 120;

const DEMO_TEXT =
  "[Mode démo] Ajoutez la clé secrète OPENAI_API_KEY dans les Secrets Cursor de l’application pour activer la vraie transcription Whisper. Cette entrée de journal a été enregistrée comme placeholder.";

function jsonError(error: string, status: number, detail?: string) {
  return NextResponse.json(
    { error, ...(detail ? { detail: detail.slice(0, 300) } : {}) },
    { status, headers: { "cache-control": "private, no-store" } },
  );
}

export async function POST(request: Request) {
  try {
    const identity = await requireIdentity(request);
    if (identity instanceof Response) return identity;

    if (!rateLimit(`transcribe:${identity.sub}`)) {
      return jsonError("Trop de requêtes. Réessayez dans une minute.", 429);
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return jsonError("Formulaire audio invalide.", 400);
    }

    const raw = form.get("audio");
    if (!(raw instanceof Blob) || raw.size === 0) {
      return jsonError("Fichier audio manquant.", 400);
    }
    if (raw.size > maxAudioBytes()) {
      return jsonError("Fichier trop volumineux (max ~24 Mo).", 413);
    }

    const originalName =
      (raw instanceof File && raw.name ? raw.name : null) || "audio";

    // Materialize immediately so the request body stream is fully consumed
    // before we open an outbound OpenAI multipart (avoids host 502 crashes).
    let file: File;
    try {
      file = await materializeAudioFile(raw, originalName);
    } catch (err) {
      return jsonError(
        "Impossible de lire le fichier audio.",
        400,
        err instanceof Error ? err.message : undefined,
      );
    }
    if (!file.size) {
      return jsonError("Fichier audio vide.", 400);
    }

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

    if (/timeout/i.test(detail)) {
      return jsonError(
        "Transcription trop longue. Essayez un fichier plus court, ou réessayez.",
        504,
        detail,
      );
    }
    if (/Whisper error 401|invalid.?api.?key|Incorrect API key/i.test(detail)) {
      return jsonError(
        "Clé OpenAI invalide ou expirée. Vérifiez OPENAI_API_KEY dans les Secrets.",
        502,
        detail,
      );
    }
    if (/Whisper error 429|rate.?limit/i.test(detail)) {
      return jsonError("OpenAI est saturé. Réessayez dans une minute.", 429, detail);
    }
    if (/Whisper error 413|too large/i.test(detail)) {
      return jsonError("Fichier trop volumineux pour Whisper.", 413, detail);
    }
    if (/format|unsupported|invalid|codec|corrupt|audio/i.test(detail)) {
      return jsonError(
        "Format audio non pris en charge ou fichier corrompu. Réessayez en mp3 / m4a / wav.",
        502,
        detail,
      );
    }
    if (/Whisper réseau|fetch failed|ECONN|ENOTFOUND/i.test(detail)) {
      return jsonError(
        "Impossible de joindre OpenAI depuis l’app. Réessayez dans un moment.",
        502,
        detail,
      );
    }
    return jsonError("Échec de la transcription. Réessayez plus tard.", 502, detail);
  }
}
