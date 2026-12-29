import { randomUUID } from "node:crypto";
import { after, NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { PCM_BYTES_PER_SEC, PCM_RATE } from "../../../lib/audio-limits";
import type { RawDiarizedSegment } from "../../../lib/diarization-types";
import { DiarizeError } from "../../../lib/diarize-error";
import {
  hasOpenAiKey,
  rateLimit,
  sanitizeApiKey,
  segmentsToFrench,
  whisperTranscribeDiarized,
  type DiarizedSegment,
  type SpeakerReference,
} from "../../../lib/openai";
import { hasHistory } from "../../../lib/history-store";
import { parseSpeakerCount, parseVocabulary } from "../../../lib/import-options";
import { parseImportSession } from "../../../lib/import-session";
import type { Voice } from "../../../lib/link-speakers";
import { hasPrecisionBackend, precisionDiarizeAudio } from "../../../lib/precision-client";
import {
  STAGE_MAX_PARTS,
  STAGE_MAX_PART_BYTES,
  addSpeakerRef,
  cacheResult,
  claimPart,
  readImportState,
  releasePart,
  clearStagedAudio,
  findPreparedJob,
  pcmToFile,
  readCachedResult,
  readPartPcm,
  readPreparedWavMeta,
  readSpeakerRefs,
  prepareStep,
  stageAudioChunk,
  subRange,
} from "../../../lib/server-mp3-pipeline";
import { beforeDeadline, startBudget, type RequestBudget } from "../../../lib/request-budget";
import { sleep } from "../../../lib/transient-network";
import type { VoiceWindow } from "../../../lib/turn-refinement";
import { scanVoices, voiceEmbeddings, type VoiceScan } from "../../../lib/voice-embedding";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Route-level mirrors of the pipeline caps. */
const MAX_AUDIO_PARTS = 2048;
const MAX_STAGE_PART_BYTES = 512 * 1024;
const MAX_SUB_SPLIT = 4;
/** Below this, too little of the budget is left to start transcribing. */
const MIN_TRANSCRIBE_MS = 8_000;
/** Time kept for translating the precision engine's output. */
const PRECISION_TRANSLATE_MS = 4_000;
/** Extra time to scan near speaker changes the background scan missed. */
const SCAN_EXTRA_MS = 3_000;

const NO_STORE = { "cache-control": "private, no-store" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function jsonError(error: string, status: number, extra: Record<string, unknown> = {}) {
  return json({ error, ...extra }, status);
}

function failure(err: unknown, where: string) {
  const detail = err instanceof Error ? err.message : "unknown";
  console.error(`diarize-audio ${where} failed`, detail);
  if (err instanceof DiarizeError) {
    return jsonError(err.message, err.status, {
      detail: detail.slice(0, 400),
      retryable: err.retryable,
      ...(err.code ? { code: err.code } : {}),
    });
  }
  // Unexpected failures (database, runtime) are worth another attempt.
  const code = (err as { code?: unknown })?.code;
  const safe = detail.replace(/postgres(ql)?:\/\/\S+/gi, "postgres://…");
  return jsonError(`Erreur serveur pendant la diarisation. ${safe.slice(0, 160)}`, 503, {
    detail: safe.slice(0, 400),
    retryable: true,
    code: typeof code === "string" ? code.slice(0, 20) : "server",
  });
}

function outOfTime(): DiarizeError {
  return new DiarizeError("Serveur trop lent pour cette requête. Nouvel essai dans un instant.", 503, true);
}

function str(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === "string" ? v.trim() : "";
}

function int(form: FormData, key: string, fallback: number): number {
  const raw = str(form, key);
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) ? n : NaN;
}

function pcmSlice(pcm: Uint8Array, startSec: number, endSec: number): Uint8Array {
  const a = Math.max(0, Math.floor(startSec * PCM_RATE)) * 2;
  const b = Math.min(pcm.length, Math.floor(endSec * PCM_RATE) * 2);
  return pcm.slice(a, Math.max(a, b));
}

/** Map this part's speakers onto the import's stable speaker references. */
async function stabilizeSpeakers(
  sub: string,
  uploadId: string,
  segments: DiarizedSegment[],
  pcm: Uint8Array,
  refs: SpeakerReference[],
  scope: string,
  maxRefs: number,
  budget: RequestBudget,
): Promise<RawDiarizedSegment[]> {
  const known = new Set(refs.map((r) => r.name));
  const mapping = new Map<string, string>();
  let count = refs.length;
  for (const s of segments) {
    if (mapping.has(s.speaker)) continue;
    if (known.has(s.speaker)) {
      mapping.set(s.speaker, s.speaker);
      continue;
    }
    let name: string | null = null;
    if (count < maxRefs) {
      const best = segments
        .filter((x) => x.speaker === s.speaker && x.start != null && x.end != null)
        .sort((a, b) => b.end! - b.start! - (a.end! - a.start!))[0];
      if (best && best.end! - best.start! >= 2.5) {
        const sample = pcmSlice(pcm, best.start!, Math.min(best.end!, best.start! + 6));
        if (sample.length >= 2.5 * PCM_BYTES_PER_SEC) {
          // A late write only costs this part the shared label.
          name = await beforeDeadline(addSpeakerRef(sub, uploadId, sample, maxRefs), budget.end - 250, () => null);
          if (name) count += 1;
        }
      }
    }
    mapping.set(s.speaker, name ?? `${scope}:${s.speaker}`);
  }
  return segments.map((s) => ({ ...s, speaker: mapping.get(s.speaker) ?? s.speaker }));
}

type PartPayload = {
  ok: true;
  phase: "part";
  chunkIndex: number;
  subIndex: number;
  subTotal: number;
  offsetSec: number;
  lengthSec: number;
  overlapSec: number;
  raw: RawDiarizedSegment[];
  voices?: Record<string, Voice>;
  windows?: VoiceWindow[];
  method: string;
  precision: boolean;
};

async function handlePart(form: FormData, viewerSub: string, uploadId: string, engine: string, budget: RequestBudget) {
  const chunkIndex = int(form, "chunkIndex", NaN);
  const subTotal = int(form, "subTotal", 1);
  const subIndex = int(form, "subIndex", 0);
  if (!(chunkIndex >= 0) || !(subTotal >= 1 && subTotal <= MAX_SUB_SPLIT) || !(subIndex >= 0 && subIndex < subTotal)) {
    return jsonError("Index de partie audio invalide.", 400);
  }
  const usePrecision = engine === "precision" && hasPrecisionBackend();
  if (!usePrecision && !hasOpenAiKey()) {
    return jsonError("OPENAI_API_KEY manquante — diarisation OpenAI indisponible.", 500);
  }
  const meta = await readPreparedWavMeta(viewerSub, uploadId);
  if (chunkIndex >= meta.partCount) return jsonError("Index de partie audio hors limites.", 400);

  const key = `${engine}:${chunkIndex}:${subTotal}:${subIndex}`;
  const cached = await readCachedResult<PartPayload>(viewerSub, uploadId, key);
  if (cached) return json(cached);

  // A page that comes back may ask again for a part still being transcribed.
  const owner = randomUUID();
  const busy = () => new DiarizeError("Cette partie est encore en cours de transcription.", 503, true, "busy");
  let waited = false;
  while (!(await claimPart(viewerSub, uploadId, key, owner))) {
    waited = true;
    if (budget.left() < 1_500) throw busy();
    await sleep(700);
    const ready = await readCachedResult<PartPayload>(viewerSub, uploadId, key);
    if (ready) return json(ready);
  }
  let stored: Promise<void> = Promise.resolve();
  try {
    const ready = await readCachedResult<PartPayload>(viewerSub, uploadId, key);
    if (ready) return json(ready);
    // The earlier attempt failed; start over with a full budget.
    if (waited && budget.left() < MIN_TRANSCRIBE_MS + 8_000) throw busy();
    return await transcribePart(form, viewerSub, uploadId, engine, budget, meta, key, (w) => (stored = w));
  } finally {
    const released = stored.catch(() => undefined).then(() => releasePart(viewerSub, uploadId, key, owner));
    keepAlive(released);
    await beforeDeadline(released, budget.end - 50, () => undefined);
  }
}

/** Let the host keep running work whose caller went away. */
function keepAlive(work: Promise<unknown>) {
  try {
    after(work.catch(() => undefined));
  } catch {
    /* outside a Next request */
  }
}

async function transcribePart(
  form: FormData,
  viewerSub: string,
  uploadId: string,
  engine: string,
  budget: RequestBudget,
  meta: Awaited<ReturnType<typeof readPreparedWavMeta>>,
  key: string,
  onStore: (write: Promise<void>) => void,
) {
  const chunkIndex = int(form, "chunkIndex", NaN);
  const subTotal = int(form, "subTotal", 1);
  const subIndex = int(form, "subIndex", 0);
  const usePrecision = engine === "precision" && hasPrecisionBackend();
  const whole = await readPartPcm(viewerSub, uploadId, chunkIndex);
  const range = subRange(whole, subIndex, subTotal);
  const pcm = whole.subarray(range.start, range.end);
  const file = pcmToFile(pcm);
  const scope = `${chunkIndex}_${subIndex}`;
  const speakerCount = parseSpeakerCount(str(form, "speakerCount"));
  const vocabulary = parseVocabulary(str(form, "vocabulary"));

  let raw: RawDiarizedSegment[] = [];
  let method = "gpt-4o-transcribe-diarize";
  let precision = false;
  if (budget.left() < MIN_TRANSCRIBE_MS) throw outOfTime();
  if (usePrecision) {
    try {
      const reserve = hasOpenAiKey() ? PRECISION_TRANSLATE_MS : 0;
      const out = await precisionDiarizeAudio(file, budget.left() - reserve);
      method = out.method || "pyannote-whisperx";
      raw = out.segments.map((s) => ({ ...s, speaker: `${scope}:${s.speaker}` }));
      precision = true;
      if (hasOpenAiKey()) raw = await segmentsToFrench(sanitizeApiKey(process.env.OPENAI_API_KEY), raw, budget.workEnd);
    } catch (err) {
      if (!hasOpenAiKey()) throw err;
      console.warn("precision diarize failed, falling back to OpenAI", err instanceof Error ? err.message : err);
      throw new DiarizeError("Précision indisponible, bascule vers OpenAI.", 503, true, "fallback");
    }
  }
  let scan: VoiceScan | null = null;
  let windows: VoiceWindow[] = [];
  try {
    if (!precision) {
      const refs = await readSpeakerRefs(viewerSub, uploadId);
      if (budget.left() < MIN_TRANSCRIBE_MS) throw outOfTime();
      if (speakerCount !== 1) scan = scanVoices(pcm, budget.left());
      const { segments } = await whisperTranscribeDiarized(file, { refs, vocabulary, timeoutMs: budget.left() });
      raw = await stabilizeSpeakers(viewerSub, uploadId, segments, pcm, refs, scope, Math.min(4, speakerCount ?? 4), budget);
    }
  } finally {
    if (scan) windows = await scan.finish();
  }
  const multi = meta.partCount > 1 || subTotal > 1;
  const several = new Set(raw.map((s) => s.speaker)).size > 1;
  const linkable = speakerCount !== 1 && (multi || Boolean(speakerCount) || (several && windows.length > 0));
  const voices = linkable && raw.length ? await voiceEmbeddings(pcm, raw, budget.left()).catch(() => ({})) : {};
  if (scan && raw.some((s) => s.wordTimes) && (multi || several)) {
    const changes = raw.slice(1).flatMap((s, i) => (s.speaker !== raw[i]!.speaker ? [s.wordTimes?.[0] ?? s.start ?? 0] : []));
    windows = await scan.finish(changes, Math.min(SCAN_EXTRA_MS, budget.left()));
  } else {
    windows = [];
  }

  const payload: PartPayload = {
    ok: true,
    phase: "part",
    chunkIndex,
    subIndex,
    subTotal,
    offsetSec: (meta.partStartsSec[chunkIndex] ?? 0) + range.start / PCM_BYTES_PER_SEC,
    lengthSec: pcm.length / PCM_BYTES_PER_SEC,
    overlapSec: range.overlapSec,
    raw,
    voices,
    windows,
    method,
    precision,
  };
  // A slow cache write must not hold back a finished result.
  const stored = cacheResult(viewerSub, uploadId, key, payload);
  onStore(stored);
  await beforeDeadline(stored, budget.end - 100, () => undefined);
  return json(payload);
}

/**
 * Voice diarization in short, idempotent requests:
 * phase=stage stores one slice, phase=run advances preparation by one bounded step,
 * phase=part runs one OpenAI call, phase=resume reports progress, phase=done frees the import.
 */
export async function POST(request: Request) {
  const budget = startBudget();
  // Every phase is idempotent, so work abandoned here is safe to retry.
  const work = handle(request, budget);
  keepAlive(work);
  return beforeDeadline<Response>(work, budget.end, () => failure(outOfTime(), "budget"));
}

async function handle(request: Request, budget: RequestBudget): Promise<Response> {
  try {
    const identity = await requireIdentity(request);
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
      if (payload.reason === "issuer_unreachable") {
        return jsonError("Vérification de session momentanément indisponible.", 503, { retryable: true });
      }
      return json(payload, identity.status || 401);
    }
    const viewerSub = identity.sub;

    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > MAX_STAGE_PART_BYTES + 64 * 1024) {
      return jsonError("Partie trop volumineuse pour la passerelle (max 512 Ko).", 413);
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return jsonError("Formulaire audio invalide.", 400);
    }

    const phase = str(form, "phase").toLowerCase();
    const uploadId = str(form, "uploadId");
    const engine = str(form, "engine").toLowerCase() === "precision" ? "precision" : "openai";

    if (!["stage", "run", "part", "resume", "done"].includes(phase)) {
      return jsonError("Version de l’app périmée. Rechargez la page puis réimportez le fichier.", 400);
    }
    if (!uploadId) return jsonError("uploadId manquant pour l’envoi audio fragmenté.", 400);

    if (phase === "done") {
      await clearStagedAudio(viewerSub, uploadId);
      return json({ ok: true, phase: "done" });
    }

    if (phase === "resume") {
      if (!rateLimit(`diarize-resume:${viewerSub}`, 120)) {
        return jsonError("Trop de reprises d’un coup. Nouvel essai dans un instant.", 429, { retryable: true });
      }
      const state = await readImportState(viewerSub, uploadId);
      if (!state) {
        const saved = await hasHistory(viewerSub, uploadId);
        return json({ ok: true, phase: "resume", found: false, saved });
      }
      const { progress, ...rest } = state;
      const saved = await hasHistory(viewerSub, uploadId);
      return json({
        ok: true,
        phase: "resume",
        found: true,
        state: { ...rest, saved },
        ...(progress ? { prepared: !("prepared" in progress), ...progress } : {}),
      });
    }

    if (phase === "part") {
      if (!rateLimit(`diarize-part:${viewerSub}`, 300)) {
        return jsonError("Trop de parties audio d’un coup. Nouvel essai dans un instant.", 429, { retryable: true });
      }
      try {
        return await handlePart(form, viewerSub, uploadId, engine, budget);
      } catch (err) {
        return failure(err, "phase=part");
      }
    }

    const safeTotal = int(form, "chunkTotal", 1);
    const safeIndex = int(form, "chunkIndex", 0);
    if (
      !(safeTotal >= 1) ||
      safeTotal > MAX_AUDIO_PARTS ||
      safeTotal > STAGE_MAX_PARTS ||
      !(safeIndex >= 0) ||
      safeIndex >= safeTotal
    ) {
      return jsonError(`Trop de morceaux audio (max ${MAX_AUDIO_PARTS}) ou index invalide.`, 400);
    }
    if (!rateLimit(`diarize-stage:${viewerSub}`, 1500)) {
      return jsonError("Trop d’envois audio en peu de temps. Nouvel essai dans un instant.", 429, { retryable: true });
    }

    const originalName = str(form, "originalName");
    const originalMime = str(form, "originalMime");
    const audio = form.get("audio");
    const blob = audio instanceof Blob && audio.size ? audio : null;
    if (blob && (blob.size > MAX_STAGE_PART_BYTES || blob.size > STAGE_MAX_PART_BYTES)) {
      return jsonError("Partie trop volumineuse pour la passerelle (max 512 Ko).", 413);
    }
    if (phase === "stage" && !blob) return jsonError("Morceau audio manquant.", 400);

    try {
      if (phase === "run") {
        const existing = await findPreparedJob(viewerSub, uploadId);
        if (existing) return json({ ok: true, prepared: true, phase: "run", ...existing });
        if (!hasOpenAiKey() && !(engine === "precision" && hasPrecisionBackend())) {
          await clearStagedAudio(viewerSub, uploadId);
          return jsonError("OPENAI_API_KEY manquante — diarisation OpenAI indisponible.", 500);
        }
      }

      if (blob) {
        await stageAudioChunk({
          sub: viewerSub,
          uploadId,
          chunkIndex: safeIndex,
          chunkTotal: safeTotal,
          bytes: new Uint8Array(await blob.arrayBuffer()),
          filename: originalName || undefined,
          mime: originalMime || undefined,
          session: parseImportSession(form.get("session")),
        });
      }
      if (phase === "stage") {
        return json({ ok: true, phase: "stage", uploadId, chunkIndex: safeIndex, chunkTotal: safeTotal });
      }

      const step = int(form, "prepareStep", 0);
      if (!(step >= 0)) return jsonError("Étape de préparation invalide.", 400);
      const job = await prepareStep({ sub: viewerSub, uploadId, step, filename: originalName || undefined });
      if ("prepared" in job) return json({ ok: true, phase: "run", uploadId, ...job });
      return json({ ok: true, prepared: true, phase: "run", ...job });
    } catch (err) {
      if (err instanceof DiarizeError && !err.retryable && !err.code?.startsWith("missing:")) {
        await clearStagedAudio(viewerSub, uploadId);
      }
      return failure(err, `phase=${phase}`);
    }
  } catch (err) {
    return failure(err, "request");
  }
}
