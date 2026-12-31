import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { canSplitWindow } from "../../../lib/adaptive-parts";
import { CHUNK_OVERLAP_SECONDS, PCM_BYTES_PER_SEC, PCM_RATE } from "../../../lib/audio-limits";
import type { RawDiarizedSegment } from "../../../lib/diarization-types";
import { DiarizeError, isQuotaError, isStorageFull } from "../../../lib/diarize-error";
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
import type { Voice } from "../../../lib/link-speakers";
import { hasPrecisionBackend, precisionDiarizeAudio } from "../../../lib/precision-client";
import {
  STAGE_MAX_PARTS,
  STAGE_MAX_PART_BYTES,
  addSpeakerRef,
  cacheResult,
  claimSpeakerRef,
  clearStagedAudio,
  findPreparedJob,
  finishedParts,
  importProgress,
  freeAfterFull,
  pcmToFile,
  readCachedResult,
  readPartPcm,
  readPreparedWavMeta,
  readSpeakerRefs,
  readStretches,
  readWindowPcm,
  prepareStep,
  stageAudioChunk,
  subRange,
} from "../../../lib/server-mp3-pipeline";
import { beforeDeadline, startBudget, type RequestBudget } from "../../../lib/request-budget";
import type { VoiceWindow } from "../../../lib/turn-refinement";
import { embedClip, scanVoices, voiceEmbeddings, type VoiceScan } from "../../../lib/voice-embedding";
import { countSpeakerVoices } from "../../../lib/voice-count";
import { candidateClips, pickVoiceRefs, sameVoice, searchRanges } from "../../../lib/voice-refs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Route-level mirrors of the pipeline caps. */
const MAX_AUDIO_PARTS = 4096;
/** Slices of an MP3 or AAC file sent a stretch at a time. */
const MAX_STREAM_PARTS = 20480;
const MAX_STAGE_PART_BYTES = 512 * 1024;
const MAX_SUB_SPLIT = 4;
/** Below this, too little of the budget is left to start transcribing. */
const MIN_TRANSCRIBE_MS = 8_000;
/** Time kept for translating the precision engine's output. */
const PRECISION_TRANSLATE_MS = 4_000;
/** Extra time to scan near speaker changes the background scan missed. */
const SCAN_EXTRA_MS = 3_000;
/** Longest search for voice references before transcription starts. */
const REFS_BUDGET_MS = 5_000;
const REF_VOICES = "ref-voices";
const COUNT_VOICES = "count-voices";
/** Longest search for a speaker-count proposal before diarization. */
const COUNT_BUDGET_MS = 18_000;
/** Longest stretch of a reference embedded to compare it. */
const REF_EMBED_SEC = 3.5;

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
      ...(err.alone ? { alone: true } : {}),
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

type RefVoices = Record<string, number[]>;
const round = (v: number[]) => v.map((x) => Math.round(x * 1000) / 1000);

/**
 * Name a voice OpenAI matched to no reference. When it sounds like a stored
 * reference, including one a parallel part just added, it takes that name.
 */
async function shareSpeakerRef(sub: string, uploadId: string, sample: Uint8Array, maxRefs: number, ms: number, taken: Set<string>) {
  const deadline = Date.now() + ms;
  const embed = (pcm: Uint8Array) => embedClip(pcm.subarray(0, REF_EMBED_SEC * PCM_BYTES_PER_SEC), deadline - Date.now());
  const vec = await embed(sample);
  if (!vec) return addSpeakerRef(sub, uploadId, sample, maxRefs);
  for (let tries = 0; tries < 4; tries++) {
    const now = await readSpeakerRefs(sub, uploadId);
    const voices = (await readCachedResult<RefVoices>(sub, uploadId, REF_VOICES)) ?? {};
    let match: string | null = null;
    let top = -1;
    for (const r of now) {
      if (taken.has(r.name)) continue;
      const other = voices[r.name] ?? (await embed(r.pcm));
      if (!other || !sameVoice(vec, other)) continue;
      const s = vec.reduce((n, x, i) => n + x * other[i]!, 0);
      if (s > top) {
        top = s;
        match = r.name;
      }
    }
    if (match) return match;
    if (now.length >= maxRefs) return null;
    const name = await claimSpeakerRef(sub, uploadId, now.length + 1, sample);
    if (name) {
      await cacheResult(sub, uploadId, REF_VOICES, { ...voices, [name]: round(vec) });
      return name;
    }
  }
  return null;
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
  shared = false,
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
          const stored = shared
            ? shareSpeakerRef(sub, uploadId, sample, maxRefs, Math.min(2_000, budget.left()), new Set([...mapping.values(), ...segments.map((x) => x.speaker)]))
            : addSpeakerRef(sub, uploadId, sample, maxRefs);
          name = await beforeDeadline(stored, budget.end - 250, () => null);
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
  diarizeMs?: number;
  budgetMs?: number;
  resumeMs?: number;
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

  // Clients that size their own calls name a stretch of the whole recording.
  const adaptive = str(form, "fromMs") !== "";
  const fromMs = int(form, "fromMs", 0);
  const toMs = str(form, "toMs") ? int(form, "toMs", 0) : undefined;
  const exactFrom = str(form, "exactFrom") === "1";
  if (adaptive && (!(fromMs >= 0) || (toMs !== undefined && !(toMs > fromMs)))) {
    return jsonError("Fenêtre audio hors limites.", 400);
  }

  const key = adaptive
    ? `${engine}:w:${fromMs}:${toMs ?? "end"}:${exactFrom ? 1 : 0}`
    : `${engine}:${chunkIndex}:${subTotal}:${subIndex}`;
  const cached = await readCachedResult<PartPayload>(viewerSub, uploadId, key);
  if (cached) return json(cached);

  let pcm: Uint8Array;
  let offsetSec: number;
  let overlapSec: number;
  if (adaptive) {
    ({ pcm, offsetSec } = await readWindowPcm(viewerSub, uploadId, { fromMs, toMs, exactFrom }));
    overlapSec = fromMs > 0 ? CHUNK_OVERLAP_SECONDS : 0;
  } else {
    const whole = await readPartPcm(viewerSub, uploadId, chunkIndex);
    const range = subRange(whole, subIndex, subTotal);
    pcm = whole.subarray(range.start, range.end);
    offsetSec = (meta.partStartsSec[chunkIndex] ?? 0) + range.start / PCM_BYTES_PER_SEC;
    overlapSec = range.overlapSec;
  }
  const file = pcmToFile(pcm);
  const scope = adaptive ? `0_${fromMs}` : `${chunkIndex}_${subIndex}`;
  const sentSec = pcm.length / PCM_BYTES_PER_SEC;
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
      if (!hasOpenAiKey() || isQuotaError(err)) throw err;
      console.warn("precision diarize failed, falling back to OpenAI", err instanceof Error ? err.message : err);
      throw new DiarizeError("Précision indisponible, bascule vers OpenAI.", 503, true, "fallback");
    }
  }
  let scan: VoiceScan | null = null;
  let windows: VoiceWindow[] = [];
  let pace: Pick<PartPayload, "diarizeMs" | "budgetMs" | "resumeMs"> = {};
  // Voices of what a slow call has delivered so far, ready in case it is cut short.
  const early: { voices: Promise<Record<string, Voice>> | null; names: Map<string, string> } = { voices: null, names: new Map() };
  try {
    if (!precision) {
      const refs = await readSpeakerRefs(viewerSub, uploadId);
      if (budget.left() < MIN_TRANSCRIBE_MS) throw outOfTime();
      if (speakerCount !== 1) scan = scanVoices(pcm, budget.left());
      const budgetMs = budget.left();
      const began = Date.now();
      let heard: Awaited<ReturnType<typeof whisperTranscribeDiarized>>;
      try {
        const whole = pcm;
        const onHeard = (segments: DiarizedSegment[]) => {
          if (speakerCount === 1 || !segments.length) return;
          early.voices = voiceEmbeddings(whole, segments, budget.left()).catch(() => ({}));
        };
        heard = await whisperTranscribeDiarized(file, { refs, vocabulary, timeoutMs: budgetMs, adaptive, onHeard });
      } catch (err) {
        if (!adaptive || !(err instanceof DiarizeError) || err.code !== "slow" || !canSplitWindow(sentSec)) throw err;
        // The client sends this stretch again in shorter pieces.
        console.warn(`diarize-audio slow call on ${sentSec.toFixed(1)} s`);
        return json({ ok: true, phase: "part", deferred: true, chunkIndex, offsetSec, lengthSec: sentSec, diarizeMs: Date.now() - began, budgetMs });
      }
      const { segments, diarizeMs, keptSec } = heard;
      if (adaptive) pace = { diarizeMs, budgetMs };
      if (keptSec != null) {
        pcm = pcm.subarray(0, Math.floor(keptSec * PCM_RATE) * 2);
        pace.resumeMs = Math.round((offsetSec + keptSec - CHUNK_OVERLAP_SECONDS) * 1000);
      }
      raw = await stabilizeSpeakers(viewerSub, uploadId, segments, pcm, refs, scope, Math.min(4, speakerCount ?? 4), budget, adaptive);
      segments.forEach((s, i) => early.names.set(s.speaker, raw[i]!.speaker));
    }
  } finally {
    if (scan) windows = await scan.finish();
  }
  if (pace.resumeMs != null) {
    const kept = pcm.length / PCM_BYTES_PER_SEC;
    windows = windows.filter((w) => w.t + w.d <= kept + 0.01);
  }
  const multi = meta.partCount > 1 || subTotal > 1 || (adaptive && (fromMs > 0 || toMs !== undefined || pace.resumeMs != null));
  const several = new Set(raw.map((s) => s.speaker)).size > 1;
  const linkable = speakerCount !== 1 && (multi || Boolean(speakerCount) || (several && windows.length > 0));
  let voices: Record<string, Voice> = {};
  if (linkable && raw.length && early.voices && pace.resumeMs != null) {
    const got = await beforeDeadline<Record<string, Voice>>(early.voices, budget.workEnd, () => ({}));
    for (const [label, v] of Object.entries(got)) {
      const name = early.names.get(label);
      if (name) voices[name] = v;
    }
  } else if (linkable && raw.length) {
    voices = await voiceEmbeddings(pcm, raw, budget.left()).catch(() => ({}));
  }
  // A single voice heard where several were announced may hide another one.
  const merged = !several && (speakerCount ?? 0) > 1;
  if (scan && raw.some((s) => s.wordTimes) && (multi || several || merged)) {
    const changes = raw.slice(1).flatMap((s, i) => (s.speaker !== raw[i]!.speaker ? [s.wordTimes?.[0] ?? s.start ?? 0] : []));
    if (pace.resumeMs == null) windows = await scan.finish(changes, Math.min(SCAN_EXTRA_MS, budget.left()));
  } else {
    windows = [];
  }

  const payload: PartPayload = {
    ok: true,
    phase: "part",
    chunkIndex,
    subIndex,
    subTotal,
    offsetSec,
    lengthSec: pcm.length / PCM_BYTES_PER_SEC,
    overlapSec,
    raw,
    voices,
    windows,
    method,
    precision,
    ...pace,
  };
  // A slow cache write must not hold back a finished result.
  await beforeDeadline(cacheResult(viewerSub, uploadId, key, payload), budget.end - 100, () => undefined);
  return json(payload);
}

/**
 * Store voice references chosen on the server, so that all parts may start
 * together. `ready: false` tells the client to find them the sequential way.
 */
async function handleRefs(form: FormData, viewerSub: string, uploadId: string, budget: RequestBudget) {
  const speakerCount = parseSpeakerCount(str(form, "speakerCount"));
  const reply = (ready: boolean, refs: number) => json({ ok: true, phase: "refs", ready, refs });
  if (speakerCount === 1) return reply(true, 0);
  const max = Math.min(4, speakerCount ?? 4);
  const known = await readSpeakerRefs(viewerSub, uploadId);
  if (known.length) return reply(true, known.length);
  const ms = Math.min(REFS_BUDGET_MS, budget.left());
  const clips = await beforeDeadline(
    readStretches(viewerSub, uploadId, searchRanges).then((s) => pickVoiceRefs(s, max, ms)),
    Date.now() + ms + 1_000,
    () => null,
  ).catch((err) => {
    if (err instanceof DiarizeError) throw err;
    console.warn("voice references unavailable", err instanceof Error ? err.message : err);
    return null;
  });
  if (!clips) return reply(false, 0);
  const voices: RefVoices = {};
  for (const [i, c] of clips.entries()) {
    const name = await claimSpeakerRef(viewerSub, uploadId, i + 1, c.pcm);
    if (name) voices[name] = round(c.vec);
  }
  const stored = Object.keys(voices).length;
  if (stored) await cacheResult(viewerSub, uploadId, REF_VOICES, voices);
  return reply(true, stored);
}

/** Propose how many people speak, from voice prints of short clips. */
async function handleCount(viewerSub: string, uploadId: string, budget: RequestBudget) {
  const cached = await readCachedResult<{ speakerCount: number | null }>(viewerSub, uploadId, COUNT_VOICES);
  if (cached) return json({ ok: true, phase: "count", speakerCount: cached.speakerCount, guessed: cached.speakerCount == null });
  await readPreparedWavMeta(viewerSub, uploadId);
  const ms = Math.min(COUNT_BUDGET_MS, budget.left());
  const deadline = Date.now() + ms;
  const stretches = await readStretches(viewerSub, uploadId, searchRanges);
  const clips = candidateClips(stretches.map((s) => ({ at: s.at, pcm: s.pcm })));
  const vecs: number[][] = [];
  for (const clip of clips) {
    if (Date.now() >= deadline) break;
    const vec = await embedClip(clip.pcm, deadline - Date.now());
    if (vec) vecs.push(vec);
  }
  const speakerCount = vecs.length ? countSpeakerVoices(vecs) : null;
  await cacheResult(viewerSub, uploadId, COUNT_VOICES, { speakerCount });
  return json({ ok: true, phase: "count", speakerCount, guessed: speakerCount == null });
}

/** Where an interrupted import stands, then its finished parts page by page. */
async function handleResume(form: FormData, viewerSub: string, uploadId: string) {
  const page = async (after: string) => {
    const { parts, next } = await finishedParts(viewerSub, uploadId, after);
    const done = parts.flatMap(({ key, payload }) => {
      const m = key.match(/^(openai|precision):w:(\d+):(\d+|end):([01])$/);
      if (!m) return [];
      return [{ engine: m[1], fromMs: Number(m[2]), ...(m[3] === "end" ? {} : { toMs: Number(m[3]) }), ...(m[4] === "1" ? { exactFrom: true } : {}), part: JSON.parse(payload) as PartPayload }];
    });
    return { done, next };
  };
  const after = str(form, "after").slice(0, 100);
  const state = await importProgress(viewerSub, uploadId);
  if (after) {
    if (!state) throw new DiarizeError("Préparation audio expirée. Réimportez le fichier.", 410, false, "expired");
    return json({ ok: true, phase: "resume", ...(await page(after)) });
  }
  if (await hasHistory(viewerSub, uploadId)) return json({ ok: true, phase: "resume", found: false, saved: true });
  if (!state) return json({ ok: true, phase: "resume", found: false });
  const { job, ...rest } = state;
  const ready = job && !("prepared" in job);
  return json({
    ok: true,
    phase: "resume",
    found: true,
    state: rest,
    progress: job ? (ready ? { ok: true, prepared: true, ...job } : { ok: true, ...job }) : null,
    ...(ready ? await page("") : { done: [], next: null }),
  });
}

/**
 * Voice diarization in short, idempotent requests:
 * phase=stage stores one slice, phase=run advances preparation by one bounded step,
 * phase=count proposes how many people speak, phase=part runs one OpenAI call,
 * phase=resume tells where an interrupted import stands, phase=done frees the import.
 */
export async function POST(request: Request) {
  const budget = startBudget();
  // Every phase is idempotent, so work abandoned here is safe to retry.
  return beforeDeadline<Response>(handle(request, budget), budget.end, () => failure(outOfTime(), "budget"));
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

    if (!["stage", "run", "refs", "count", "part", "resume", "done"].includes(phase)) {
      return jsonError("Version de l’app périmée. Rechargez la page puis réimportez le fichier.", 400);
    }
    if (!uploadId) return jsonError("uploadId manquant pour l’envoi audio fragmenté.", 400);

    if (phase === "done") {
      await clearStagedAudio(viewerSub, uploadId);
      return json({ ok: true, phase: "done" });
    }

    if (phase === "resume") {
      if (!rateLimit(`diarize-resume:${viewerSub}`, 600)) {
        return jsonError("Trop de reprises d’import d’un coup. Nouvel essai dans un instant.", 429, { retryable: true });
      }
      try {
        return await handleResume(form, viewerSub, uploadId);
      } catch (err) {
        await freeAfterFull(viewerSub, uploadId, err);
        return failure(err, "phase=resume");
      }
    }

    if (phase === "refs") {
      if (!rateLimit(`diarize-refs:${viewerSub}`, 20)) {
        return jsonError("Trop d’imports audio d’un coup. Nouvel essai dans un instant.", 429, { retryable: true });
      }
      try {
        return await handleRefs(form, viewerSub, uploadId, budget);
      } catch (err) {
        await freeAfterFull(viewerSub, uploadId, err);
        return failure(err, "phase=refs");
      }
    }

    if (phase === "count") {
      if (!rateLimit(`diarize-count:${viewerSub}`, 20)) {
        return jsonError("Trop d’imports audio d’un coup. Nouvel essai dans un instant.", 429, { retryable: true });
      }
      try {
        return await handleCount(viewerSub, uploadId, budget);
      } catch (err) {
        await freeAfterFull(viewerSub, uploadId, err);
        return failure(err, "phase=count");
      }
    }

    if (phase === "part") {
      if (!rateLimit(`diarize-part:${viewerSub}`, 300)) {
        return jsonError("Trop de parties audio d’un coup. Nouvel essai dans un instant.", 429, { retryable: true });
      }
      try {
        return await handlePart(form, viewerSub, uploadId, engine, budget);
      } catch (err) {
        await freeAfterFull(viewerSub, uploadId, err);
        return failure(err, "phase=part");
      }
    }

    const safeTotal = int(form, "chunkTotal", 1);
    const safeIndex = int(form, "chunkIndex", 0);
    const stream = str(form, "streamSize") ? { size: int(form, "streamSize", 0), slice: int(form, "streamSlice", 0) } : undefined;
    const most = stream ? MAX_STREAM_PARTS : Math.min(MAX_AUDIO_PARTS, STAGE_MAX_PARTS);
    if (!(safeTotal >= 1) || safeTotal > most || !(safeIndex >= 0) || safeIndex >= safeTotal) {
      return jsonError(`Trop de morceaux audio (max ${most}) ou index invalide.`, 400);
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
          stream,
        });
      }
      if (phase === "stage") {
        return json({ ok: true, phase: "stage", uploadId, chunkIndex: safeIndex, chunkTotal: safeTotal });
      }

      const step = int(form, "prepareStep", 0);
      if (!(step >= 0)) return jsonError("Étape de préparation invalide.", 400);
      const job = await prepareStep({ sub: viewerSub, uploadId, step, filename: originalName || undefined, canWait: str(form, "wait") === "1" });
      if ("prepared" in job) return json({ ok: true, phase: "run", uploadId, ...job });
      return json({ ok: true, prepared: true, phase: "run", ...job });
    } catch (err) {
      if (isStorageFull(err)) await freeAfterFull(viewerSub, uploadId, err);
      else if (err instanceof DiarizeError && !err.retryable && !err.code?.startsWith("missing:")) {
        await clearStagedAudio(viewerSub, uploadId);
      }
      return failure(err, `phase=${phase}`);
    }
  } catch (err) {
    return failure(err, "request");
  }
}
