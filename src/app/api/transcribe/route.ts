import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { materializeAudioFile } from "../../../lib/audio-file";
import { WHISPER_MAX_BYTES } from "../../../lib/audio-limits";
import {
  hasOpenAiKey,
  maxAudioBytes,
  rateLimit,
  whisperTranscribeSmart,
} from "../../../lib/openai";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Allow Whisper + optional multi-part chunking on longer recordings. */
export const maxDuration = 300;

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
      return jsonError(
        `Partie trop volumineuse pour Whisper (max ${Math.round(WHISPER_MAX_BYTES / (1024 * 1024))} Mo). Murmure découpe automatiquement les gros fichiers.`,
        413,
      );
    }

    const originalName =
      (raw instanceof File && raw.name ? raw.name : null) || "audio";

    // Safari retry: shorter ffmpeg segments without client Web Audio (OOM).
    const segRaw = form.get("segmentSeconds");
    const forceRaw = form.get("forceSplit");
    const segmentSeconds =
      typeof segRaw === "string" && /^\d+$/.test(segRaw)
        ? Number(segRaw)
        : undefined;
    const forceSplit =
      forceRaw === "1" ||
      forceRaw === "true" ||
      (typeof forceRaw === "string" && forceRaw.toLowerCase() === "yes");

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
          chunked: false,
          parts: 1,
          message:
            "Transcription en mode démo : OPENAI_API_KEY n’est pas configurée. L’entrée est tout de même sauvegardée.",
        },
        { headers: { "cache-control": "private, no-store" } },
      );
    }

    const result = await whisperTranscribeSmart(file, {
      segmentSeconds,
      forceSplit,
    });
    return NextResponse.json(
      {
        text: result.text || "(aucun texte détecté)",
        demoMode: false,
        chunked: result.chunked,
        parts: result.parts,
        method: result.method,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : "unknown";
    console.error("transcribe failed", detail);

    if (/timeout/i.test(detail)) {
      return jsonError(
        "Transcription trop longue. Le fichier sera découpé automatiquement si possible — réessayez.",
        504,
        detail,
      );
    }
    if (/découpage|ffmpeg absent|trop volumineux/i.test(detail)) {
      return jsonError(detail, 413, detail);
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
      return jsonError(
        "Fichier trop volumineux pour Whisper. Murmure tente un découpage automatique — réessayez, ou exportez en WAV.",
        413,
        detail,
      );
    }
    if (/format|unsupported|invalid|codec|corrupt/i.test(detail)) {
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
    // Always JSON — never let an unexpected throw become an opaque HTML 502.
    return jsonError(
      "Échec de la transcription. Réessayez ; un découpage plus court sera tenté automatiquement.",
      502,
      detail,
    );
  }
}
