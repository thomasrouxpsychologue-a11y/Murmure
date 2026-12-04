import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { materializeAudioFile } from "../../../lib/audio-file";
import { WHISPER_MAX_BYTES } from "../../../lib/audio-limits";
import {
  buildDiarizationResult,
  resultToTurns,
} from "../../../lib/diarization-build";
import { turnsToMarkdown } from "../../../lib/diarize-md";
import type { RawDiarizedSegment } from "../../../lib/diarization-types";
import {
  hasOpenAiKey,
  maxAudioBytes,
  rateLimit,
  whisperTranscribeDiarized,
} from "../../../lib/openai";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function jsonError(error: string, status: number, detail?: string) {
  return NextResponse.json(
    { error, ...(detail ? { detail: detail.slice(0, 300) } : {}) },
    { status, headers: { "cache-control": "private, no-store" } },
  );
}

/**
 * Voice diarization: multipart audio → structured segments + Markdown
 * (gpt-4o-transcribe-diarize). Accepts one or more `audio` parts.
 */
export async function POST(request: Request) {
  try {
    const identity = await requireIdentity(request);
    if (identity instanceof Response) return identity;

    if (!rateLimit(`diarize-audio:${identity.sub}`, 10)) {
      return jsonError("Trop de requêtes. Réessayez dans une minute.", 429);
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return jsonError("Formulaire audio invalide.", 400);
    }

    const title =
      (typeof form.get("title") === "string"
        ? String(form.get("title")).trim()
        : "") || "Note";
    const createdAt =
      typeof form.get("createdAt") === "string"
        ? String(form.get("createdAt"))
        : undefined;

    const rawFiles = form.getAll("audio").filter((x) => x instanceof Blob) as Blob[];
    if (!rawFiles.length) {
      return jsonError("Fichier audio manquant pour la diarisation vocale.", 400);
    }

    if (!hasOpenAiKey()) {
      return jsonError(
        "OPENAI_API_KEY manquante — diarisation vocale indisponible.",
        503,
      );
    }

    const allSegments: RawDiarizedSegment[] = [];
    let offsetSec = 0;

    for (let i = 0; i < rawFiles.length; i++) {
      const raw = rawFiles[i]!;
      if (!raw.size) continue;
      if (raw.size > maxAudioBytes()) {
        return jsonError(
          `Partie trop volumineuse pour la diarisation (max ${Math.round(WHISPER_MAX_BYTES / (1024 * 1024))} Mo).`,
          413,
        );
      }
      const name =
        (raw instanceof File && raw.name ? raw.name : null) ||
        `part-${i + 1}.wav`;
      const file = await materializeAudioFile(raw, name);
      const { segments } = await whisperTranscribeDiarized(file);
      for (const s of segments) {
        allSegments.push({
          ...s,
          speaker: `${i}:${s.speaker}`,
          start: s.start != null ? s.start + offsetSec : undefined,
          end: s.end != null ? s.end + offsetSec : undefined,
        });
      }
      const lastEnd = segments.reduce(
        (m, s) => Math.max(m, s.end ?? 0),
        0,
      );
      offsetSec += lastEnd > 0 ? lastEnd : 90;
    }

    if (!allSegments.length) {
      return jsonError("Aucun segment locuteur détecté.", 502);
    }

    const result = buildDiarizationResult({
      title,
      createdAt,
      method: "gpt-4o-transcribe-diarize",
      raw: allSegments,
    });
    const turns = resultToTurns(result).map((t) => ({
      speaker: t.speaker,
      text: t.text,
    }));
    const markdown = turnsToMarkdown({ title, createdAt, turns });

    return NextResponse.json(
      {
        markdown,
        result,
        demoMode: false,
        method: "gpt-4o-transcribe-diarize",
        segments: result.rawSegmentCount,
        turns: turns.length,
        overlaps: result.segments.filter((s) => s.overlap).length,
        shortTurns: result.segments.filter((s) => s.shortTurn).length,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : "unknown";
    console.error("diarize-audio failed", detail);
    return jsonError(
      "Échec de la diarisation vocale. Réessayez, ou utilisez la diarisation texte.",
      502,
      detail,
    );
  }
}
