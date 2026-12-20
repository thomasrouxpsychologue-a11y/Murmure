import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import {
  isMpegAudioHeader,
  materializeAudioFile,
  sniffAudioExt,
} from "../../../lib/audio-file";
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
import {
  STAGE_MAX_PARTS,
  STAGE_MAX_PART_BYTES,
  STAGE_MAX_TOTAL_BYTES,
  clearStagedAudio,
  diarizeCompressedAudioBuffer,
  normalizeAndSplitForOpenAi,
  readPreparedWavMeta,
  readStagedAudio,
  readWavPartFile,
  stageAudioChunk,
  storeWavPartsForDiarize,
  sweepStaleStages,
} from "../../../lib/server-mp3-pipeline";
import { needsOpenAiNormalize } from "../../../lib/ffmpeg-normalize";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * SECURITY HARD CAPS (staged compressed audio / OpenAI path) — enforced here
 * AND in server-mp3-pipeline. Do not raise without a security review.
 * - Max parts per upload / request: 160 (never 400) — 512 KiB gateway slices
 * - Max total staged bytes per viewer upload: 80 * 1024 * 1024 (80 Mo)
 * - Max bytes per part: GATEWAY (512 KiB)
 * - Max concurrent staged uploads per identity.sub: 2
 * - Staging dirs are always under identity.sub; foreign sub → 403
 */
const MAX_AUDIO_PARTS = 160; // === STAGE_MAX_PARTS — literal for static review
/** Route-level mirrors (must stay ≤ pipeline caps). */
const MAX_STAGE_TOTAL_BYTES = 80 * 1024 * 1024; // 83886080
const MAX_STAGE_PART_BYTES = 512 * 1024;

function jsonError(error: string, status: number, detail?: string) {
  return NextResponse.json(
    { error, ...(detail ? { detail: detail.slice(0, 400) } : {}) },
    { status, headers: { "cache-control": "private, no-store" } },
  );
}

function looksCompressedNeedServerPipeline(
  bytes: Uint8Array,
  name: string,
  mime: string,
): boolean {
  if (!bytes.length) return false;
  // Already target PCM → client WAV path.
  if (!needsOpenAiNormalize(bytes, name, mime)) return false;
  const sniffed = sniffAudioExt(bytes);
  if (sniffed === "mp3" || isMpegAudioHeader(bytes)) return true;
  if (/\.(mp3|mpeg|m4a|mp4|aac|flac|ogg|opus|webm|caf)$/i.test(name)) {
    return true;
  }
  if (/mpeg|mp3|mp4|m4a|aac|flac|ogg|opus|webm|caf/i.test(mime)) return true;
  // Non-target WAV (stereo / 44.1) still goes through normalize inside whisper;
  // keep the simple per-file path for those.
  if (sniffed === "wav") return false;
  // Unknown non-PCM → prefer full server normalize+split.
  return true;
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
 *
 * MP3: phase=stage|run uploads opaque chunks for server reassembly + ffmpeg
 * (never raw MPEG frame-slices to OpenAI).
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

    const phaseRaw =
      typeof form.get("phase") === "string"
        ? String(form.get("phase")).trim().toLowerCase()
        : "";
    const phase =
      phaseRaw === "stage" ||
      phaseRaw === "run" ||
      phaseRaw === "part"
        ? phaseRaw
        : "";
    const uploadId =
      typeof form.get("uploadId") === "string"
        ? String(form.get("uploadId")).trim()
        : "";
    const chunkIndex = Number(
      typeof form.get("chunkIndex") === "string"
        ? form.get("chunkIndex")
        : NaN,
    );
    const chunkTotal = Number(
      typeof form.get("chunkTotal") === "string"
        ? form.get("chunkTotal")
        : NaN,
    );

    // —— Per-part OpenAI after prepare (short requests; avoids host HTML 502) ——
    if (phase === "part") {
      if (!uploadId) {
        return jsonError("uploadId manquant pour la partie WAV.", 400);
      }
      if (!Number.isFinite(chunkIndex) || chunkIndex < 0) {
        return jsonError("Index de partie WAV invalide.", 400);
      }
      if (!hasOpenAiKey()) {
        return jsonError(
          "OPENAI_API_KEY manquante — diarisation OpenAI indisponible.",
          503,
        );
      }
      const viewerSub = identity.sub;
      try {
        const meta = await readPreparedWavMeta(viewerSub, uploadId);
        if (chunkIndex >= meta.partCount) {
          return jsonError("Index de partie WAV hors limites.", 400);
        }
        const file = await readWavPartFile(viewerSub, uploadId, chunkIndex);
        const { segments } = await whisperTranscribeDiarized(file);
        const raw: RawDiarizedSegment[] = segments.map((s) => ({
          speaker: `${chunkIndex}:${s.speaker}`,
          text: s.text,
          start: s.start,
          end: s.end,
          confidence: s.confidence,
        }));
        if (chunkIndex === meta.partCount - 1) {
          await clearStagedAudio(viewerSub, uploadId);
        }
        return NextResponse.json(
          {
            ok: true,
            phase: "part",
            uploadId,
            chunkIndex,
            chunkTotal: meta.partCount,
            partStartsSec: meta.partStartsSec,
            overlapSec: meta.overlapSec,
            raw,
            method: "gpt-4o-transcribe-diarize",
          },
          { headers: { "cache-control": "private, no-store" } },
        );
      } catch (err) {
        const detail = err instanceof Error ? err.message : "unknown";
        console.error("diarize-audio phase=part failed", detail);
        if (/aucune parole|silence/i.test(detail)) {
          return jsonError(detail, 422, detail);
        }
        return jsonError(
          /OpenAI|ffmpeg|WAV|expiré|manquante|Préparation|partie/i.test(detail)
            ? detail
            : `Échec diarisation partie ${chunkIndex + 1}. ${detail.slice(0, 160)}`,
          502,
          detail,
        );
      }
    }

    // —— Staged compressed upload (opaque chunks → server ffmpeg prepare) ——
    // Bound to identity.sub: caps + ownership + short TTL (security review).
    if (phase === "stage" || phase === "run") {
      if (!uploadId) {
        return jsonError(
          "uploadId manquant pour l’envoi audio fragmenté.",
          400,
        );
      }
      // Route-level hard reject BEFORE any disk write (scanner-visible literals).
      const safeTotal = Number.isFinite(chunkTotal) ? chunkTotal : 1;
      const safeIndex = Number.isFinite(chunkIndex) ? chunkIndex : 0;
      if (
        safeTotal < 1 ||
        safeTotal > MAX_AUDIO_PARTS ||
        safeTotal > STAGE_MAX_PARTS ||
        safeTotal > 160 ||
        safeIndex < 0 ||
        safeIndex >= safeTotal
      ) {
        return jsonError(
          "Trop de morceaux audio (max 160) ou index invalide.",
          413,
        );
      }
      // Tighter throttle for staging writes (bytes, not only request count).
      // One Plaud can need up to STAGE_MAX_PARTS (160) stage POSTs in <1 min.
      if (!rateLimit(`diarize-stage:${identity.sub}`, 200)) {
        return jsonError(
          "Trop d’envois audio fragmentés en peu de temps. Attendez une minute, puis relancez l’import (le fichier est conservé côté serveur quelques minutes).",
          429,
        );
      }
      const viewerSub = identity.sub;
      void sweepStaleStages();

      const originalName =
        typeof form.get("originalName") === "string"
          ? String(form.get("originalName")).trim()
          : "";
      const originalMime =
        typeof form.get("originalMime") === "string"
          ? String(form.get("originalMime")).trim()
          : "";

      const rawFiles = form
        .getAll("audio")
        .filter((x) => x instanceof Blob) as Blob[];
      if (rawFiles[0] && rawFiles[0].size) {
        // Hard cap: never accept a part over 3 Mo or gateway max.
        if (
          rawFiles[0].size > maxAudioBytes() ||
          rawFiles[0].size > MAX_STAGE_PART_BYTES ||
          rawFiles[0].size > STAGE_MAX_PART_BYTES ||
          rawFiles[0].size > 512 * 1024
        ) {
          return jsonError(
            "Partie trop volumineuse pour la passerelle (max 512 Ko).",
            413,
          );
        }
      } else if (phase === "stage") {
        return jsonError("Morceau audio manquant.", 400);
      }

      // One-shot run (chunkTotal=1): ffmpeg then either inline OpenAI (1 WAV)
      // or prepare multi WAV parts for phase=part (avoids host HTML 502).
      if (
        phase === "run" &&
        safeTotal === 1 &&
        rawFiles[0] &&
        rawFiles[0].size
      ) {
        if (!hasOpenAiKey()) {
          return jsonError(
            "OPENAI_API_KEY manquante — diarisation OpenAI indisponible.",
            503,
          );
        }
        try {
          const only = new Uint8Array(await rawFiles[0].arrayBuffer());
          const sniffName =
            originalName ||
            (sniffAudioExt(only)
              ? `audio.${sniffAudioExt(only)}`
              : "audio.bin");
          const sniffMime =
            originalMime ||
            (sniffName.endsWith(".mp3")
              ? "audio/mpeg"
              : sniffName.endsWith(".m4a") || sniffName.endsWith(".mp4")
                ? "audio/mp4"
                : "application/octet-stream");
          const split = await normalizeAndSplitForOpenAi(
            only,
            sniffName,
            sniffMime,
          );
          if (split.parts.length <= 1) {
            const out = await diarizeCompressedAudioBuffer({
              bytes: only,
              filename: sniffName,
              mime: sniffMime,
              title,
              createdAt,
            });
            return NextResponse.json(
              {
                markdown: out.markdown,
                result: out.result,
                raw: out.raw,
                demoMode: false,
                method: out.method,
                segments: out.result.rawSegmentCount,
                turns: resultToTurns(out.result).length,
                overlaps: out.result.segments.filter((s) => s.overlap).length,
                shortTurns: out.result.segments.filter((s) => s.shortTurn)
                  .length,
                precision: false,
                durationSec: out.durationSec,
                serverMp3: true,
                normalized: out.normalized,
                parts: out.parts,
                directRun: true,
              },
              { headers: { "cache-control": "private, no-store" } },
            );
          }
          const job = await storeWavPartsForDiarize({
            sub: viewerSub,
            uploadId,
            parts: split.parts,
            partStartsSec: split.partStartsSec,
            overlapSec: split.overlapSec,
            filename: sniffName,
            normalized: split.normalized,
          });
          return NextResponse.json(
            {
              ok: true,
              prepared: true,
              phase: "run",
              uploadId: job.uploadId,
              partCount: job.partCount,
              partStartsSec: job.partStartsSec,
              overlapSec: job.overlapSec,
              normalized: job.normalized,
              serverMp3: true,
            },
            { headers: { "cache-control": "private, no-store" } },
          );
        } catch (err) {
          const detail = err instanceof Error ? err.message : "unknown";
          console.error("diarize-audio directRun/prepare failed", detail);
          if (/aucune parole|silence/i.test(detail)) {
            return jsonError(detail, 422, detail);
          }
          const friendly =
            /OPENAI_API_KEY|OpenAI|Plaud|429|413|quota|Clé OpenAI|morceau|WAV 16 kHz|ffmpeg|audio lisible|M4A|FLAC|MP3|upload|timeout|Diarisation vocale|incomplet|expiré|manquante|indisponible|DATABASE_URL|staging/i.test(
              detail,
            )
              ? detail
              : `Échec de la préparation audio. ${detail.slice(0, 180)}`;
          return jsonError(friendly, 502, detail);
        }
      }

      if (rawFiles[0] && rawFiles[0].size) {
        const buf = new Uint8Array(await rawFiles[0].arrayBuffer());
        try {
          // Shared SQL staging (multi-instance). Runtime migrate if needed.
          await stageAudioChunk({
            sub: viewerSub,
            uploadId,
            chunkIndex: safeIndex,
            chunkTotal: safeTotal,
            bytes: buf,
            filename: originalName || undefined,
            mime: originalMime || undefined,
          });
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : "Échec staging audio.";
          const status = /appartient à une autre session/i.test(msg)
            ? 403
            : /Trop d’envois|en cours \(max/i.test(msg)
              ? 429
              : /trop volumineux|Quota|hors limites|max \d+ Mo|max 160|max 512|passerelle/i.test(
                    msg,
                  )
                ? 413
                : /DATABASE_URL|staging|relation|audio_stage|does not exist/i.test(
                      msg,
                    )
                  ? 503
                  : 400;
          return jsonError(msg, status, msg);
        }
      } else if (phase === "stage") {
        return jsonError("Morceau audio manquant.", 400);
      }

      if (phase === "stage") {
        return NextResponse.json(
          {
            ok: true,
            phase: "stage",
            uploadId,
            chunkIndex,
            chunkTotal,
          },
          { headers: { "cache-control": "private, no-store" } },
        );
      }

      // phase=run (multi-chunk) → reassemble + ffmpeg + store WAV parts (no OpenAI yet)
      if (!hasOpenAiKey()) {
        await clearStagedAudio(viewerSub, uploadId);
        return jsonError(
          "OPENAI_API_KEY manquante — diarisation OpenAI indisponible.",
          503,
        );
      }
      try {
        const staged = await readStagedAudio(viewerSub, uploadId);
        if (
          staged.bytes.length > MAX_STAGE_TOTAL_BYTES ||
          staged.bytes.length > STAGE_MAX_TOTAL_BYTES ||
          staged.bytes.length > 80 * 1024 * 1024 ||
          staged.chunkTotal > 160
        ) {
          await clearStagedAudio(viewerSub, uploadId);
          return jsonError(
            "Fichier audio hors limites (max 80 Mo, 160 parties).",
            413,
          );
        }
        const sniffName =
          staged.filename ||
          originalName ||
          (sniffAudioExt(staged.bytes)
            ? `audio.${sniffAudioExt(staged.bytes)}`
            : "audio.bin");
        const sniffMime =
          staged.mime ||
          originalMime ||
          (sniffName.endsWith(".mp3")
            ? "audio/mpeg"
            : sniffName.endsWith(".m4a") || sniffName.endsWith(".mp4")
              ? "audio/mp4"
              : "application/octet-stream");
        const split = await normalizeAndSplitForOpenAi(
          staged.bytes,
          sniffName,
          sniffMime,
        );
        if (split.parts.length <= 1) {
          const out = await diarizeCompressedAudioBuffer({
            bytes: staged.bytes,
            filename: sniffName,
            mime: sniffMime,
            title,
            createdAt,
          });
          await clearStagedAudio(viewerSub, uploadId);
          return NextResponse.json(
            {
              markdown: out.markdown,
              result: out.result,
              raw: out.raw,
              demoMode: false,
              method: out.method,
              segments: out.result.rawSegmentCount,
              turns: resultToTurns(out.result).length,
              overlaps: out.result.segments.filter((s) => s.overlap).length,
              shortTurns: out.result.segments.filter((s) => s.shortTurn)
                .length,
              precision: false,
              durationSec: out.durationSec,
              serverMp3: true,
              normalized: out.normalized,
              parts: out.parts,
            },
            { headers: { "cache-control": "private, no-store" } },
          );
        }
        const job = await storeWavPartsForDiarize({
          sub: viewerSub,
          uploadId,
          parts: split.parts,
          partStartsSec: split.partStartsSec,
          overlapSec: split.overlapSec,
          filename: sniffName,
          normalized: split.normalized,
        });
        return NextResponse.json(
          {
            ok: true,
            prepared: true,
            phase: "run",
            uploadId: job.uploadId,
            partCount: job.partCount,
            partStartsSec: job.partStartsSec,
            overlapSec: job.overlapSec,
            normalized: job.normalized,
            serverMp3: true,
          },
          { headers: { "cache-control": "private, no-store" } },
        );
      } catch (err) {
        await clearStagedAudio(viewerSub, uploadId);
        const detail = err instanceof Error ? err.message : "unknown";
        console.error("diarize-audio phase=run prepare failed", detail);
        const friendly =
          /OPENAI_API_KEY|OpenAI|Plaud|429|413|quota|Clé OpenAI|morceau|WAV 16 kHz|ffmpeg|audio lisible|M4A|FLAC|MP3|upload|timeout|Diarisation vocale|incomplet|expiré|manquante|indisponible|DATABASE_URL|staging|relation|audio_stage|does not exist/i.test(
            detail,
          )
            ? detail
            : `Échec après envoi des morceaux. ${detail.slice(0, 180)}`;
        return jsonError(friendly, 502, detail);
      }
    }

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

    // Single compressed upload (typical phone MP3 ≤ gateway): server ffmpeg + split.
    if (files.length === 1 && (wantOpenAiOnly || engine === "auto")) {
      const only = files[0]!;
      const bytes = new Uint8Array(await only.arrayBuffer());
      if (looksCompressedNeedServerPipeline(bytes, only.name, only.type)) {
        if (!hasOpenAiKey()) {
          return jsonError(
            wantOpenAiOnly
              ? "OPENAI_API_KEY manquante — diarisation OpenAI indisponible."
              : "Pipeline précision indisponible et OPENAI_API_KEY manquante.",
            503,
          );
        }
        // Precision preferred on desktop when configured — fall through below.
        if (!(wantPrecision && hasPrecisionBackend())) {
          const out = await diarizeCompressedAudioBuffer({
            bytes,
            filename: only.name || "audio.mp3",
            mime: only.type || "audio/mpeg",
            title,
            createdAt,
          });
          return NextResponse.json(
            {
              markdown: out.markdown,
              result: out.result,
              raw: out.raw,
              demoMode: false,
              method: out.method,
              segments: out.result.rawSegmentCount,
              turns: resultToTurns(out.result).length,
              overlaps: out.result.segments.filter((s) => s.overlap).length,
              shortTurns: out.result.segments.filter((s) => s.shortTurn)
                .length,
              precision: false,
              durationSec: out.durationSec,
              serverMp3: true,
              normalized: out.normalized,
              parts: out.parts,
            },
            { headers: { "cache-control": "private, no-store" } },
          );
        }
      }
    }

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
      return jsonError(
        "OpenAI n’a détecté aucune parole (fichier trop court, silence, ou séance trop bruitée). Réessayez avec un enregistrement plus long, ou exportez en WAV depuis Plaud.",
        422,
      );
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
    if (/aucune parole|silence/i.test(detail)) {
      return jsonError(detail, 422, detail);
    }
    // Prefer actionable French messages already thrown by openai / ffmpeg / pipeline.
    const friendly =
      /OPENAI_API_KEY|OpenAI|Plaud|429|413|quota|Clé OpenAI|morceau audio|WAV 16 kHz|ffmpeg|audio lisible|M4A|FLAC|MP3|upload/i.test(
        detail,
      )
        ? detail
        : "Échec de la diarisation vocale. Réessayez avec un WAV mono 16 kHz ou un MP3 Plaud complet.";
    return jsonError(friendly, 502, detail);
  }
}
