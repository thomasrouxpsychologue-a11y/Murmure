import { canSplitWindow } from "./adaptive-parts";
import { OPENAI_CALL_TIMEOUT_MS, PCM_BYTES_PER_SEC } from "./audio-limits";
import { DiarizeError, isQuotaError, isQuotaRefusal, quotaError } from "./diarize-error";
import { coveredBy, readDiarizeStream } from "./diarize-stream";
import { needsOpenAiNormalize, normalizeToPcmWav16k } from "./ffmpeg-normalize";
import { looksFrench, withFrenchText, type SentencePair } from "./french-transcript";
import { passagesToFrench, transcriptToFrench } from "./translate-french";
import { timedTextUntil, withTimedText, type TimedWord } from "./word-timing";
import { isSilentPcm, wavPcm, wrapPcm16k } from "./wav-split";

const DIARIZE_FIELDS = {
  model: "gpt-4o-transcribe-diarize",
  response_format: "diarized_json",
  chunking_strategy: "auto",
  language: "fr",
  // gpt-4o-transcribe-diarize rejects `prompt` (400 invalid_value).
  temperature: "0",
} as const;

/** Supplies the words: the diarization model often answers real French speech in English. */
const FRENCH_TEXT_FIELDS = {
  model: "gpt-transcribe",
  response_format: "json",
  "languages[]": "fr",
} as const;
const FRENCH_TEXT_DELAY_MS = 1_500;
/** Supplies only the time of each word; its text is never shown. */
const WORD_TIME_FIELDS = {
  model: "whisper-1",
  response_format: "verbose_json",
  "timestamp_granularities[]": "word",
  language: "fr",
} as const;
const WORD_TIME_DELAY_MS = 500;
/** How long a finished part waits for word times before placing words without them. */
const WORD_TIME_GRACE_MS = 4_000;
/** Shortest beginning of a slow call worth keeping. */
const MIN_KEPT_SEC = 8;
/** Time kept after a cut-short call to assemble and store its result. */
const KEPT_RESERVE_MS = 600;
/** Stop waiting once the rest of a call is expected this far past the deadline. */
const HOPELESS = 1.3;
/** Prepare to keep a partial result once the call is expected this close to the deadline. */
const AT_RISK = 0.85;
/** A call cut short is assumed to have needed this much more than it was given. */
const UNFINISHED = 1.15;
/** OpenAI delivers segments about 25 s of audio at a time. */
const BURST_SEC = 25;

export function sanitizeApiKey(value: string | undefined | null): string {
  if (!value) return "";
  return value.trim().replace(/^["']+|["']+$/g, "").trim();
}

export function hasOpenAiKey(): boolean {
  return Boolean(sanitizeApiKey(process.env.OPENAI_API_KEY));
}

export type SpeakerReference = { name: string; pcm: Uint8Array };

function buildAudioMultipart(
  bytes: Uint8Array,
  refs: SpeakerReference[],
  fields: Record<string, string> = DIARIZE_FIELDS,
  keywords: string[] = [],
): { body: Buffer; contentType: string } {
  const boundary = `----InterlocuteursForm${Date.now().toString(16)}${Math.random().toString(16).slice(2, 8)}`;
  const parts: Buffer[] = [];
  const push = (s: string) => parts.push(Buffer.from(s, "utf8"));
  const field = (name: string, value: string) =>
    push(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);

  push(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
  );
  parts.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  push("\r\n");
  for (const [k, v] of Object.entries(fields)) field(k, v);
  for (const k of keywords) field("keywords[]", k);
  for (const ref of refs) {
    field("known_speaker_names[]", ref.name);
    field(
      "known_speaker_references[]",
      `data:audio/wav;base64,${Buffer.from(wrapPcm16k(ref.pcm)).toString("base64")}`,
    );
  }
  push(`--${boundary}--\r\n`);
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

export type DiarizedSegment = {
  speaker: string;
  text: string;
  start?: number;
  end?: number;
  /** 0–1 when the API exposes a score. */
  confidence?: number;
  /** Measured [start, end] of each word of `text`, flattened. */
  wordTimes?: number[];
};

type DiarizeApiJson = {
  text?: string;
  segments?: {
    speaker?: string;
    text?: string;
    start?: number;
    end?: number;
    confidence?: number;
    avg_logprob?: number;
  }[];
};

function parseDiarizeResponse(
  data: DiarizeApiJson,
  durationSec: number,
): { text: string; segments: DiarizedSegment[] } {
  const segments: DiarizedSegment[] = (data.segments ?? [])
    .map((s) => {
      let confidence: number | undefined;
      if (typeof s.confidence === "number" && Number.isFinite(s.confidence)) {
        confidence = Math.min(1, Math.max(0, s.confidence));
      } else if (typeof s.avg_logprob === "number" && Number.isFinite(s.avg_logprob)) {
        confidence = Math.min(1, Math.max(0, 1 + s.avg_logprob / 2));
      }
      return {
        speaker: (s.speaker || "A").trim() || "A",
        text: (s.text || "").trim(),
        start: typeof s.start === "number" ? s.start : undefined,
        end: typeof s.end === "number" ? s.end : undefined,
        confidence,
      };
    })
    .filter((s) => s.text);

  const text = (data.text ?? "").trim() || segments.map((s) => s.text).join(" ").trim();
  if (!segments.length && text) {
    segments.push({ speaker: "A", text, start: 0, end: durationSec });
  }
  return { text, segments };
}

async function postDiarize(
  key: string,
  bytes: Uint8Array,
  refs: SpeakerReference[],
  timeoutMs: number,
  fields: Record<string, string> = DIARIZE_FIELDS,
  cancel?: AbortSignal,
  keywords: string[] = [],
): Promise<{ status: number; body: string }> {
  const { body, contentType } = buildAudioMultipart(bytes, refs, fields, keywords);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  if (cancel?.aborted) ac.abort();
  cancel?.addEventListener("abort", () => ac.abort(), { once: true });
  try {
    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": contentType },
      body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength) as BodyInit,
      signal: ac.signal,
    });
    return { status: res.status, body: await res.text() };
  } catch (err) {
    if (ac.signal.aborted) throw tooSlow();
    throw unreachable(err);
  } finally {
    clearTimeout(timer);
  }
}

const tooSlow = () => new DiarizeError("Diarisation vocale trop lente (timeout OpenAI).", 503, true, "slow");
const unreachable = (err: unknown) =>
  new DiarizeError(`Réseau OpenAI indisponible : ${err instanceof Error ? err.message : "échec"}`, 503, true);

type DiarizeReply = {
  status: number;
  body: string;
  /** Set when only the beginning arrived: seconds covered and the time they are charged. */
  kept?: { untilSec: number; tookMs: number };
};

/** Diarization call read as a stream, so a call that runs out of time keeps what it delivered. */
async function streamDiarize(
  key: string,
  bytes: Uint8Array,
  refs: SpeakerReference[],
  deadline: number,
  durationSec: number,
  cancel: AbortSignal,
  onHeard?: (segments: DiarizedSegment[]) => void,
): Promise<DiarizeReply> {
  const { body, contentType } = buildAudioMultipart(bytes, refs, { ...DIARIZE_FIELDS, stream: "true" });
  const started = Date.now();
  const ac = new AbortController();
  const abort = () => ac.abort();
  const timer = setTimeout(abort, Math.max(1, deadline - started));
  if (cancel.aborted) abort();
  cancel.addEventListener("abort", abort, { once: true });
  const usable = (covered: number) => covered >= MIN_KEPT_SEC && covered < durationSec;
  let covered = 0;
  const reserve = setTimeout(() => {
    if (usable(covered)) abort();
  }, Math.max(1, deadline - KEPT_RESERVE_MS - started));
  let heard = 0;
  try {
    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": contentType },
      body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength) as BodyInit,
      signal: ac.signal,
    });
    if (!res.ok || !res.body || !/event-stream/i.test(res.headers.get("content-type") ?? "")) {
      return { status: res.status, body: await res.text() };
    }
    let gaveUp = false;
    const out = await readDiarizeStream(res.body, ac.signal, (sec, at, segments) => {
      covered = sec;
      if (!usable(sec)) return false;
      const limit = deadline - KEPT_RESERVE_MS;
      // A pause before the end of a burst must not make the call look slower.
      const done = Math.max(sec, Math.floor((sec + 5) / BURST_SEC) * BURST_SEC);
      const expected = started + ((at - started) * durationSec) / done;
      if (segments.length > heard && expected - started > (deadline - started) * AT_RISK) {
        heard = segments.length;
        onHeard?.(parseDiarizeResponse({ segments }, durationSec).segments);
      }
      gaveUp = Date.now() >= limit || expected - started > (deadline - started) * HOPELESS;
      return gaveUp;
    });
    if (out.error && isQuotaRefusal(429, out.error)) throw quotaError();
    if (out.complete) return { status: 200, body: JSON.stringify({ text: out.text, segments: out.segments }) };
    const untilSec = coveredBy(out.segments);
    if (usable(untilSec)) {
      // The whole call needed more than the time it had, however early its beginning arrived.
      const floor = ((Date.now() - started) * UNFINISHED * untilSec) / durationSec;
      const tookMs = Math.round(Math.max(out.lastAt - started, floor));
      return { status: 200, body: JSON.stringify({ segments: out.segments }), kept: { untilSec, tookMs } };
    }
    if (ac.signal.aborted || gaveUp) throw tooSlow();
    throw new DiarizeError("Réponse OpenAI interrompue.", 503, true);
  } catch (err) {
    if (err instanceof DiarizeError) throw err;
    if (ac.signal.aborted) throw tooSlow();
    throw unreachable(err);
  } finally {
    clearTimeout(timer);
    clearTimeout(reserve);
    cancel.removeEventListener("abort", abort);
    abort();
  }
}

function checkOpenAiStatus(res: { status: number; body: string }): void {
  if (res.status >= 200 && res.status < 300) return;
  const clipped = res.body.slice(0, 280);
  if (isQuotaRefusal(res.status, res.body)) throw quotaError();
  if (res.status === 401 || res.status === 403) {
    throw new DiarizeError(
      "Clé OpenAI refusée (401/403). Vérifiez OPENAI_API_KEY dans les secrets Cursor.",
      500,
    );
  }
  if (res.status === 429) {
    throw new DiarizeError("OpenAI saturé (429). Nouvel essai dans un instant.", 429, true);
  }
  if (res.status === 408 || res.status === 409 || res.status >= 500) {
    throw new DiarizeError(`OpenAI momentanément indisponible (${res.status}).`, 503, true);
  }
  if (res.status === 413) {
    throw new DiarizeError("Partie audio trop lourde pour OpenAI.", 503, true, "slow");
  }
  if (/invalid.?file|could not be decoded|unsupported|format|corrupted|too short/i.test(clipped)) {
    throw new DiarizeError(
      `Ce fichier ne semble pas être un audio lisible. Importez un WAV, MP3, M4A, AAC, ALAC, FLAC, OGG, CAF ou WEBM. Détail : ${clipped}`,
      422,
    );
  }
  throw new DiarizeError(`Échec diarisation OpenAI (${res.status}). ${clipped}`, 500);
}

function readOpenAiJson(body: string): DiarizeApiJson {
  try {
    return JSON.parse(body) as DiarizeApiJson;
  } catch {
    throw new DiarizeError("Réponse OpenAI illisible.", 503, true);
  }
}

/** French words of one part, retried once in place when time allows. */
async function frenchText(
  key: string,
  wav: Uint8Array,
  deadline: number,
  cancel: AbortSignal,
  keywords: string[],
): Promise<string> {
  const send = (hints: string[]) =>
    postDiarize(key, wav, [], Math.max(1, deadline - Date.now()), FRENCH_TEXT_FIELDS, cancel, hints);
  const once = async () => {
    let res = await send(keywords);
    // Vocabulary is only a hint: never fail an import over it.
    if (keywords.length && (res.status === 400 || res.status === 422)) res = await send([]);
    checkOpenAiStatus(res);
    return (readOpenAiJson(res.body).text ?? "").trim();
  };
  try {
    return await once();
  } catch (err) {
    if (cancel.aborted || !(err instanceof DiarizeError && err.retryable) || deadline - Date.now() < 8_000) throw err;
    await new Promise((r) => setTimeout(r, err.status === 429 ? 1_500 : 400));
    if (cancel.aborted) throw err;
    return once();
  }
}

/** Timed words of one part. Optional: any failure yields none. */
async function wordTimes(key: string, wav: Uint8Array, deadline: number, cancel: AbortSignal, onQuota: (err: DiarizeError) => void): Promise<TimedWord[]> {
  try {
    await new Promise((r) => setTimeout(r, WORD_TIME_DELAY_MS));
    if (cancel.aborted) return [];
    const res = await postDiarize(key, wav, [], Math.max(1, deadline - Date.now()), WORD_TIME_FIELDS, cancel);
    if (isQuotaRefusal(res.status, res.body)) onQuota(quotaError());
    if (res.status < 200 || res.status >= 300) return [];
    const words = (JSON.parse(res.body) as { words?: TimedWord[] }).words;
    return Array.isArray(words) ? words.filter((w) => w && typeof w.word === "string") : [];
  } catch {
    return [];
  }
}

function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<T>((r) => {
      timer = setTimeout(() => r(fallback), Math.max(0, ms));
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Same segments, speakers and timing, with every text in French. */
export async function segmentsToFrench<T extends { text: string }>(
  key: string,
  segments: T[],
  deadline: number,
): Promise<T[]> {
  const spoken = segments.filter((s) => s.text?.trim());
  const french = await passagesToFrench(key, spoken.map((s) => s.text.trim()), deadline);
  return spoken.map((s, i) => ({ ...s, text: french[i]! }));
}

/**
 * Voice-based speaker diarization via gpt-4o-transcribe-diarize, with the
 * words taken from a parallel gpt-transcribe call, translated into French and
 * placed by word times from whisper-1.
 * Always sends PCM WAV mono 16 kHz. Silence yields no segments.
 */
export async function whisperTranscribeDiarized(
  file: File,
  opts: { refs?: SpeakerReference[]; timeoutMs?: number; vocabulary?: string[]; adaptive?: boolean; onHeard?: (segments: DiarizedSegment[]) => void } = {},
): Promise<{
  text: string;
  segments: DiarizedSegment[];
  /** Time the diarization call took. */
  diarizeMs?: number;
  /** Set when only this many seconds from the start were transcribed. */
  keptSec?: number;
}> {
  const key = sanitizeApiKey(process.env.OPENAI_API_KEY);
  if (!key) throw new DiarizeError("OPENAI_API_KEY manquante.", 500);

  const timeoutMs = opts.timeoutMs ?? OPENAI_CALL_TIMEOUT_MS;
  const started = Date.now();
  const deadline = started + timeoutMs;
  let bytes: Uint8Array = new Uint8Array(await file.arrayBuffer());
  if (!bytes.length) throw new DiarizeError("Fichier audio vide.", 422);
  if (needsOpenAiNormalize(bytes, file.name, file.type)) {
    bytes = (await normalizeToPcmWav16k(bytes, file.name)).bytes;
  }
  const pcm = wavPcm(bytes);
  const durationSec = pcm.length / PCM_BYTES_PER_SEC;
  if (durationSec < 0.3 || isSilentPcm(pcm)) return { text: "", segments: [] };
  const wav = wrapPcm16k(pcm);

  const cancel = new AbortController();
  const refs = opts.refs ?? [];
  const sentAt = Date.now();
  const call = (withRefs: SpeakerReference[], stream = Boolean(opts.adaptive) && canSplitWindow(durationSec)): Promise<DiarizeReply> =>
    stream
      ? streamDiarize(key, wav, withRefs, deadline, durationSec, cancel.signal, opts.onHeard)
      : postDiarize(key, wav, withRefs, Math.max(1, deadline - Date.now()), DIARIZE_FIELDS, cancel.signal);
  const diarize = call(refs);
  // Exhausted credits seen by any of the calls end the wait at once.
  let quota: DiarizeError | null = null;
  const onQuota = (err: unknown) => {
    if (!isQuotaError(err) || quota) return;
    quota = err;
    cancel.abort();
  };
  // Two uploads opened at the same instant sometimes leave the diarization call hanging.
  let release = () => {};
  const delay = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, FRENCH_TEXT_DELAY_MS);
    release = () => {
      clearTimeout(timer);
      resolve();
    };
    cancel.signal.addEventListener("abort", release, { once: true });
  });
  const french = delay.then(async (): Promise<SentencePair[]> => {
    if (cancel.signal.aborted) return [];
    const text = await frenchText(key, wav, deadline, cancel.signal, opts.vocabulary ?? []);
    return text ? transcriptToFrench(key, text, deadline, cancel.signal) : [];
  });
  french.catch(onQuota);
  const timing = delay.then(() => (cancel.signal.aborted ? [] : wordTimes(key, wav, deadline, cancel.signal, onQuota)));
  const refused = (r: DiarizeReply) => (r.status === 400 || r.status === 422) && !isQuotaRefusal(r.status, r.body);
  try {
    let res = await diarize;
    if (refused(res) && opts.adaptive && /stream/i.test(res.body) && deadline - Date.now() > 5_000) {
      res = await call(refs, false);
    }
    if (refused(res) && refs.length && deadline - Date.now() > 5_000) {
      res = await call([], false);
    }

    checkOpenAiStatus(res);
    const diarizeMs = Math.max(1, res.kept?.tookMs ?? Date.now() - sentAt);
    const diarized = parseDiarizeResponse(readOpenAiJson(res.body), durationSec);
    if (!diarized.segments.length) {
      if (res.kept) throw tooSlow();
      return diarized;
    }

    release();
    if (res.kept) {
      const wait = Math.max(0, deadline - KEPT_RESERVE_MS / 2 - Date.now());
      const [pairs, timed] = await Promise.all([
        within<SentencePair[] | null>(french.catch(() => null), wait, null),
        within<TimedWord[]>(timing, wait, []),
      ]);
      if (quota) throw quota;
      const keptSec = res.kept.untilSec;
      const segments = pairs?.length ? timedTextUntil(diarized.segments, pairs, timed, durationSec, keptSec) : null;
      if (!segments?.length) throw tooSlow();
      return { text: segments.map((s) => s.text).join(" "), segments, diarizeMs, keptSec };
    }
    const pairs = await french;
    if (!pairs.length) {
      // No words heard by the French model: keep only diarized text that is French.
      const segments = await segmentsToFrench(key, diarized.segments.filter((s) => looksFrench(s.text)), deadline);
      return { text: segments.map((s) => s.text).join(" "), segments, diarizeMs };
    }
    const source = pairs.map((p) => p.source).join(" ");
    const timed = await within<TimedWord[]>(timing, Math.min(WORD_TIME_GRACE_MS, deadline - Date.now()), []);
    const segments = withTimedText(diarized.segments, pairs, timed, durationSec) ?? withFrenchText(diarized.segments, source, pairs);
    return { text: segments.map((s) => s.text).join(" "), segments, diarizeMs };
  } catch (err) {
    throw quota ?? err;
  } finally {
    cancel.abort();
  }
}

const buckets = new Map<string, { count: number; resetAt: number }>();

export function rateLimit(key: string, limit = 20, windowMs = 60_000): boolean {
  const now = Date.now();
  const cur = buckets.get(key);
  if (!cur || now >= cur.resetAt) {
    if (buckets.size > 1000) {
      for (const [k, b] of buckets) if (now >= b.resetAt) buckets.delete(k);
    }
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (cur.count >= limit) return false;
  cur.count += 1;
  return true;
}
