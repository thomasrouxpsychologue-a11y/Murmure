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
  let method = "pyannote-whisperx";
  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    const out = await precisionDiarizeAudio(file);
    method = out.method || method;
    for (const s of out.segments) {
      allSegments.push({
        ...s,
        speaker: `${i}:${s.speaker}`,
        start: s.start != null ? s.start + offsetSec : undefined,
        end: s.end != null ? s.end + offsetSec : undefined,
      });
    }
    const lastEnd = out.segments.reduce((m, s) => Math.max(m, s.end ?? 0), 0);
    offsetSec += lastEnd > 0 ? lastEnd : 90;
  }
  return { raw: allSegments, method };
}

/**
 * Voice diarization: primary = pyannote sidecar when configured;
 * OpenAI gpt-4o-transcribe-diarize as explicit/secondary path.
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
    const engineRaw =
      typeof form.get("engine") === "string"
        ? String(form.get("engine")).trim().toLowerCase()
        : "precision";
    const engine =
      engineRaw === "openai" || engineRaw === "auto" || engineRaw === "precision"
        ? engineRaw
        : "precision";

    const rawFiles = form.getAll("audio").filter((x) => x instanceof Blob) as Blob[];
    if (!rawFiles.length) {
      return jsonError("Fichier audio manquant pour la diarisation vocale.", 400);
    }

    const files: File[] = [];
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
      files.push(await materializeAudioFile(raw, name));
    }
    if (!files.length) {
      return jsonError("Fichier audio vide.", 400);
    }

    let raw: RawDiarizedSegment[] = [];
    let method = "pyannote-whisperx";
    let usedPrecision = false;

    const wantPrecision = engine === "precision" || engine === "auto";
    if (wantPrecision && hasPrecisionBackend()) {
      try {
        const out = await diarizeWithPrecision(files);
        raw = out.raw;
        method = out.method;
        usedPrecision = true;
      } catch (err) {
        if (engine === "precision") throw err;
        console.warn(
          "precision diarize failed, falling back",
          err instanceof Error ? err.message : err,
        );
      }
    } else if (engine === "precision" && !hasPrecisionBackend()) {
      return jsonError(
        "Pipeline précision requis : DIARIZE_PRECISION_URL + sidecar pyannote (HF_TOKEN, GPU conseillé).",
        503,
      );
    }

    if (!usedPrecision) {
      if (!hasOpenAiKey()) {
        return jsonError(
          "Aucun moteur disponible (DIARIZE_PRECISION_URL ou OPENAI_API_KEY).",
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
      "Échec de la diarisation vocale. Réessayez, ou utilisez la diarisation texte.",
      502,
      detail,
    );
  }
}
