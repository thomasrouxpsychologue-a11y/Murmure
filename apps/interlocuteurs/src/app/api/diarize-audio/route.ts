import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { materializeAudioFile } from "../../../lib/audio-file";
import { WHISPER_MAX_BYTES } from "../../../lib/audio-limits";
import { buildDiarizationResult, resultToTurns } from "../../../lib/diarization-build";
import { turnsToMarkdown } from "../../../lib/diarize-md";
import type { RawDiarizedSegment } from "../../../lib/diarization-types";
import {
  hasPrecisionBackend,
  precisionDiarizeAudio,
} from "../../../lib/precision-client";
import {
  hasOpenAiKey,
  maxAudioBytes,
  rateLimit,
  whisperTranscribeDiarized,
} from "../../../lib/openai";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Cap parts per request to avoid unbounded paid OpenAI spend. */
const MAX_AUDIO_PARTS = 40;

function jsonError(error: string, status: number, detail?: string) {
  return NextResponse.json(
    { error, ...(detail ? { detail: detail.slice(0, 300) } : {}) },
    { status, headers: { "cache-control": "private, no-store" } },
  );
}

async function diarizeWithOpenAi(
  files: File[],
): Promise<{ raw: RawDiarizedSegment[]; method: string }> {
  const allSegments: RawDiarizedSegment[] = [];
  let offsetSec = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    const { segments } = await whisperTranscribeDiarized(file);
    for (const s of segments) {
      allSegments.push({
        ...s,
        // Keep part-prefixed keys so speakers aren't falsely merged across chunks.
        speaker: `${i}:${s.speaker}`,
        start: s.start != null ? s.start + offsetSec : undefined,
        end: s.end != null ? s.end + offsetSec : undefined,
      });
    }
    const lastEnd = segments.reduce((m, s) => Math.max(m, s.end ?? 0), 0);
    offsetSec += lastEnd > 0 ? lastEnd : 90;
  }

  return { raw: allSegments, method: "gpt-4o-transcribe-diarize" };
}

async function diarizeWithPrecision(
  files: File[],
): Promise<{ raw: RawDiarizedSegment[]; method: string }> {
  const allSegments: RawDiarizedSegment[] = [];
  let offsetSec = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    const { segments, method } = await precisionDiarizeAudio(file);
    for (const s of segments) {
      allSegments.push({
        ...s,
        speaker: `${i}:${s.speaker}`,
        start: s.start != null ? s.start + offsetSec : undefined,
        end: s.end != null ? s.end + offsetSec : undefined,
      });
    }
    const lastEnd = segments.reduce((m, s) => Math.max(m, s.end ?? 0), 0);
    offsetSec += lastEnd > 0 ? lastEnd : 90;
    if (i === files.length - 1) {
      return { raw: allSegments, method: method || "pyannote-whisperx" };
    }
  }

  return { raw: allSegments, method: "pyannote-whisperx" };
}

/**
 * Voice diarization → structured segments + Markdown.
 * Prefer local pyannote/WhisperX sidecar when DIARIZE_PRECISION_URL is set
 * and the client requests `engine=precision` (or `auto`).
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
        : "") || "Diarisation";
    const createdAt =
      typeof form.get("createdAt") === "string"
        ? String(form.get("createdAt"))
        : undefined;
    const engineRaw =
      typeof form.get("engine") === "string"
        ? String(form.get("engine")).trim().toLowerCase()
        : "auto";
    const engine =
      engineRaw === "precision" || engineRaw === "openai" || engineRaw === "auto"
        ? engineRaw
        : "auto";

    const rawFiles = form
      .getAll("audio")
      .filter((x) => x instanceof Blob) as Blob[];
    if (!rawFiles.length) {
      return jsonError("Fichier audio manquant.", 400);
    }
    if (rawFiles.length > MAX_AUDIO_PARTS) {
      return jsonError(
        `Trop de parties audio (max ${MAX_AUDIO_PARTS}). Découpez le fichier ou réduisez sa taille.`,
        413,
      );
    }

    const files: File[] = [];
    for (let i = 0; i < rawFiles.length; i++) {
      const raw = rawFiles[i]!;
      if (!raw.size) continue;
      if (raw.size > maxAudioBytes()) {
        return jsonError(
          `Partie trop volumineuse (max ${Math.round(WHISPER_MAX_BYTES / (1024 * 1024))} Mo).`,
          413,
        );
      }
      const name =
        (raw instanceof File && raw.name ? raw.name : null) ||
        `part-${i + 1}.wav`;
      files.push(await materializeAudioFile(raw, name));
    }

    if (!files.length) {
      return jsonError("Fichier audio vide.", 400);
    }

    const preferPrecision =
      hasPrecisionBackend() &&
      (engine === "precision" || engine === "auto");
    const preferOpenAi =
      engine === "openai" ||
      (engine === "auto" && !preferPrecision) ||
      (engine === "precision" && !hasPrecisionBackend());

    let raw: RawDiarizedSegment[] = [];
    let method = "gpt-4o-transcribe-diarize";
    let usedPrecision = false;

    if (preferPrecision) {
      try {
        const out = await diarizeWithPrecision(files);
        raw = out.raw;
        method = out.method;
        usedPrecision = true;
      } catch (err) {
        if (engine === "precision") {
          throw err;
        }
        // auto: fall through to OpenAI
        console.warn(
          "precision diarize failed, falling back",
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (!usedPrecision) {
      if (!hasOpenAiKey()) {
        if (engine === "openai" || preferOpenAi) {
          return jsonError(
            "OPENAI_API_KEY manquante — diarisation vocale indisponible.",
            503,
          );
        }
        return jsonError(
          "Aucun moteur de diarisation disponible (OPENAI_API_KEY ou DIARIZE_PRECISION_URL).",
          503,
        );
      }
      const out = await diarizeWithOpenAi(files);
      raw = out.raw;
      method = out.method;
    }

    if (!raw.length) {
      return jsonError("Aucun segment locuteur détecté.", 502);
    }

    const result = buildDiarizationResult({
      title,
      createdAt,
      method,
      raw,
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
        method,
        segments: result.rawSegmentCount,
        turns: turns.length,
        overlaps: result.segments.filter((s) => s.overlap).length,
        shortTurns: result.segments.filter((s) => s.shortTurn).length,
        precision: usedPrecision,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : "unknown";
    console.error("diarize-audio failed", detail);
    return jsonError(
      "Échec de la diarisation vocale. Réessayez avec un autre fichier.",
      502,
      detail,
    );
  }
}
