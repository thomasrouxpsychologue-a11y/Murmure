import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { materializeAudioFile } from "../../../lib/audio-file";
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
 * Voice diarization → structured segments + Markdown.
 * Mobile path: OpenAI. Desktop: precision when configured, else OpenAI fallback.
 */
export async function POST(request: Request) {
  try {
    const identity = await requireIdentity(request);
    // Platform may still inject HTML before we run; when we do run without a
    // viewer, always answer JSON 401/403 (never an HTML error document).
    if (identity instanceof Response) {
      const body = await identity.text();
      let payload: { error?: string; reason?: string } = {
        error: identity.status === 403 ? "forbidden" : "unauthorized",
      };
      try {
        payload = { ...payload, ...(JSON.parse(body) as object) };
      } catch {
        /* keep defaults */
      }
      return NextResponse.json(payload, {
        status: identity.status || 401,
        headers: {
          "cache-control": "private, no-store",
          "content-type": "application/json",
        },
      });
    }

    // Long Plaud exports → many gateway-sized parts (parallel ×4).
    // 180/min keeps a ~1–2 h session under the cap without false 429s.
    if (!rateLimit(`diarize-audio:${identity.sub}`, 180)) {
      return jsonError(
        "Trop de parties audio d’un coup. Attendez une minute, puis réimportez (ou exportez un fichier plus court).",
        429,
      );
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
        : "openai";
    const engine =
      engineRaw === "openai" || engineRaw === "auto" || engineRaw === "precision"
        ? engineRaw
        : "openai";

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
          `Partie trop volumineuse pour la passerelle (max ${Math.round(maxAudioBytes() / (1024 * 1024))} Mo). Découpez côté client.`,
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

    const wantPrecision = engine === "precision" || engine === "auto";
    const wantOpenAiOnly = engine === "openai";

    let raw: RawDiarizedSegment[] = [];
    let method = "gpt-4o-transcribe-diarize";
    let usedPrecision = false;

    if (wantPrecision) {
      if (!hasPrecisionBackend()) {
        if (engine === "precision") {
          // Fall through to OpenAI when secrets are not yet linked.
          if (!hasOpenAiKey()) {
            return jsonError(
              "Précision non configurée (DIARIZE_PRECISION_URL + DIARIZE_PRECISION_TOKEN) et OPENAI_API_KEY manquante.",
              503,
            );
          }
        }
      } else {
        try {
          const out = await diarizeWithPrecision(files);
          raw = out.raw;
          method = out.method;
          usedPrecision = true;
        } catch (err) {
          if (engine === "precision" && !hasOpenAiKey()) {
            throw err;
          }
          console.warn(
            "precision diarize failed, falling back to OpenAI",
            err instanceof Error ? err.message : err,
          );
        }
      }
    }

    if (!usedPrecision && (wantOpenAiOnly || engine === "auto" || engine === "precision")) {
      if (!hasOpenAiKey()) {
        return jsonError(
          wantOpenAiOnly
            ? "OPENAI_API_KEY manquante — diarisation OpenAI indisponible."
            : "Pipeline précision indisponible et OPENAI_API_KEY manquante.",
          503,
        );
      }
      const out = await diarizeWithOpenAi(files);
      raw = out.raw;
      method = out.method;
    } else if (!usedPrecision) {
      return jsonError(
        "Pipeline précision indisponible. Liez les secrets sidecar, ou choisissez OpenAI.",
        503,
      );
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
        raw,
        demoMode: false,
        method,
        segments: result.rawSegmentCount,
        turns: turns.length,
        overlaps: result.segments.filter((s) => s.overlap).length,
        shortTurns: result.segments.filter((s) => s.shortTurn).length,
        precision: usedPrecision,
        durationSec: result.durationSec,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : "unknown";
    console.error("diarize-audio failed", detail);
    // Prefer actionable French messages already thrown by openai.ts / precision.
    const friendly =
      /OPENAI_API_KEY|OpenAI|Plaud|429|413|quota|Clé OpenAI|morceau audio|WAV 16 kHz|ffmpeg|audio lisible|M4A|FLAC|MP3/i.test(
        detail,
      )
        ? detail
        : "Échec de la diarisation vocale. Réessayez avec un WAV mono 16 kHz ou un MP3 Plaud complet.";
    return jsonError(friendly, 502, detail);
  }
}
