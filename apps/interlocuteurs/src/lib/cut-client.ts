/** Browser side of /decoupe. All decoding and cutting happen on the server. */

import { apiFetch, isAuthSessionError } from "./api-fetch";
import { isAppleWebKit } from "./audio-file";
import {
  CHUNK_RETRY_BYTES,
  CLIENT_UPLOAD_BYTES,
  MAX_AUDIO_SECONDS,
  MAX_AUDIO_TOLERANCE_SECONDS,
  MIN_UPLOAD_BYTES,
  STAGE_TOTAL_BYTES,
  UPLOAD_MAX_BYTES,
  UPLOAD_PARALLEL,
  UPLOAD_PARALLEL_WEBKIT,
} from "./audio-limits";
import { prepareClientWhisperParts } from "./client-audio-chunk";
import { CUT_READ_BYTES, decodeFrame, type CutProgress, type CutSourceInfo, type CutTarget } from "./cut-plan";
import { newHistoryId } from "./history-types";
import { GatewayError, readJsonResponse } from "./http-json";
import { backoff, isRetryableStatus, isTransientNetworkError } from "./transient-network";
import { canReduceWav, parseWavInfo, type WavInfo } from "./wav-split";

const API = "/api/decoupe";
const TIMEOUT_MS = 45_000;

export class CutError extends Error {
  constructor(message: string, readonly status: number, readonly retryable: boolean, readonly code?: string) {
    super(message);
    this.name = "CutError";
  }
}

type Fields = Record<string, string | number>;
type Reply<T> = { head: T; body: Uint8Array };

async function once<T>(fields: Fields, audio: Blob | null, signal?: AbortSignal): Promise<Reply<T>> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  if (audio) form.append("audio", audio, "chunk.bin");
  const res = await apiFetch(API, { method: "POST", body: form, timeoutMs: TIMEOUT_MS, signal });
  const type = res.headers.get("content-type") || "";
  if (res.ok && !/json|html/i.test(type)) {
    const framed = decodeFrame<T>(await res.arrayBuffer());
    if (!framed) throw new GatewayError("Réponse serveur incomplète.", 502);
    return framed;
  }
  const head = await readJsonResponse<T & { error?: string; retryable?: boolean; code?: string }>(res, "Découpe impossible");
  if (!res.ok) throw new CutError(head.error || `Découpe impossible (${res.status}).`, res.status, head.retryable ?? isRetryableStatus(res.status), head.code);
  return { head, body: new Uint8Array(0) };
}

const statusOf = (err: unknown) => (err instanceof CutError || err instanceof GatewayError ? err.status : 0);
const codeOf = (err: unknown) => (err instanceof CutError ? err.code : undefined);
const aborted = () => new DOMException("Opération annulée.", "AbortError");

async function call<T = { ok: boolean }>(
  fields: Fields,
  opts: { audio?: Blob; signal?: AbortSignal; attempts?: number; onRetry?: (err: unknown) => void } = {},
): Promise<Reply<T>> {
  const max = opts.attempts ?? 5;
  for (let attempt = 1; ; attempt++) {
    if (opts.signal?.aborted) throw aborted();
    try {
      return await once<T>(fields, opts.audio ?? null, opts.signal);
    } catch (err) {
      if (opts.signal?.aborted) throw aborted();
      const again = !isAuthSessionError(err) && (err instanceof CutError ? err.retryable : isTransientNetworkError(err));
      const limited = statusOf(err) === 429;
      if (!again || attempt >= (limited ? Math.max(max, 10) : max)) throw err;
      opts.onRetry?.(err);
      await backoff(attempt, limited ? 3_000 : 600);
    }
  }
}

async function pool(count: number, lanes: () => number, fn: (i: number) => Promise<void>) {
  let next = 0;
  let failure: { err: unknown } | null = null;
  await Promise.all(
    Array.from({ length: Math.min(lanes(), count) }, async (_, lane) => {
      while (!failure && next < count && lane < lanes()) {
        try {
          await fn(next++);
        } catch (err) {
          failure ??= { err };
        }
      }
    }),
  );
  if (failure) throw (failure as { err: unknown }).err;
}

const lanesFor = () => (isAppleWebKit() ? UPLOAD_PARALLEL_WEBKIT : UPLOAD_PARALLEL);

/* ---------- Large WAV files ---------- */

function sampleAt(v: DataView, p: number, info: WavInfo): number {
  if (info.format === 3) return v.getFloat32(p, true) * 32767;
  switch (info.bitsPerSample) {
    case 8: return (v.getUint8(p) - 128) * 256;
    case 16: return v.getInt16(p, true);
    case 24: return v.getInt16(p + 1, true);
    default: return v.getInt32(p, true) / 65536;
  }
}

function pcmHeader(bytes: number, rate: number): Uint8Array {
  const h = new Uint8Array(44);
  const v = new DataView(h.buffer);
  const put = (o: number, s: string) => [...s].forEach((c, i) => (h[o + i] = c.charCodeAt(0)));
  put(0, "RIFF");
  v.setUint32(4, 36 + bytes, true);
  put(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  put(36, "data");
  v.setUint32(40, bytes, true);
  return h;
}

/**
 * A PCM WAV above the upload cap is reduced here, window by window in plain JS,
 * to the best mono quality that fits. Other files go up untouched.
 */
export async function fitForUpload(file: Blob, name: string, onProgress?: (share: number) => void): Promise<{ blob: Blob; note: string | null }> {
  const mb = Math.round(file.size / (1024 * 1024));
  const cap = STAGE_TOTAL_BYTES / (1024 * 1024);
  if (file.size <= STAGE_TOTAL_BYTES) return { blob: file, note: null };
  const info = parseWavInfo(new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer()));
  if (!canReduceWav(info) || file.size > UPLOAD_MAX_BYTES) {
    throw new Error(`Fichier trop volumineux (${mb} Mo, max ${cap} Mo). Exportez-le en MP3 ou M4A avant de l’ouvrir.`);
  }
  const available = file.size - info.dataStart;
  const frames = Math.floor((info.dataSize > 0 && info.dataSize <= available ? info.dataSize : available) / info.blockAlign);
  const seconds = frames / info.sampleRate;
  if (seconds > MAX_AUDIO_SECONDS + MAX_AUDIO_TOLERANCE_SECONDS) throw new Error(`Enregistrement trop long (max ${MAX_AUDIO_SECONDS / 3600} h).`);

  const rate = [48000, 44100, 32000, 24000, 22050, 16000].find((r) => r <= info.sampleRate && seconds * r * 2 + 44 <= STAGE_TOTAL_BYTES);
  if (!rate) {
    const r = await prepareClientWhisperParts(file, name, { onProgress: (p) => onProgress?.(p.index / p.total) });
    return { blob: new Blob(r.parts, { type: "audio/wav" }), note: `WAV de ${mb} Mo réduit en 16 kHz mono compressé pour tenir sous ${cap} Mo.` };
  }

  const ratio = info.sampleRate / rate;
  const outFrames = Math.floor(frames / ratio);
  const step = info.bitsPerSample / 8;
  const window = Math.floor((1024 * 1024) / info.blockAlign);
  const parts: Blob[] = [new Blob([pcmHeader(outFrames * 2, rate) as BlobPart])];
  let acc = 0, n = 0, pos = 0, written = 0;
  for (let f = 0; f < frames; f += window) {
    const count = Math.min(window, frames - f);
    const a = info.dataStart + f * info.blockAlign;
    const v = new DataView(await file.slice(a, a + count * info.blockAlign).arrayBuffer());
    const out = new Int16Array(Math.ceil(count / ratio) + 2);
    let o = 0;
    for (let i = 0; i < count; i++) {
      let s = 0;
      for (let c = 0; c < info.channels; c++) s += sampleAt(v, i * info.blockAlign + c * step, info);
      acc += s / info.channels;
      n++;
      if (++pos >= ratio) {
        pos -= ratio;
        const x = Math.round(acc / n);
        out[o++] = Number.isFinite(x) ? Math.max(-32768, Math.min(32767, x)) : 0;
        acc = n = 0;
      }
    }
    const keep = Math.min(o, outFrames - written);
    written += keep;
    parts.push(new Blob([out.subarray(0, keep) as BlobPart]));
    onProgress?.((f + count) / frames);
  }
  if (written < outFrames) parts.push(new Blob([new Uint8Array((outFrames - written) * 2)]));
  return { blob: new Blob(parts, { type: "audio/wav" }), note: `WAV de ${mb} Mo réduit en ${String(rate / 1000).replace(".", ",")} kHz mono pour tenir sous ${cap} Mo.` };
}

/* ---------- Session ---------- */

export type Progress = (message: string, share: number | null) => void;

type Analyzed = { done: false; step: number; analyzedSec: number; guessSec: number | null } | { done: true; info: CutSourceInfo };

function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export type CutFile = { blob: Blob; ext: string; mime: string; note?: string };

export class CutSession {
  id = "";
  info!: CutSourceInfo;
  peaks = new Uint8Array(0);
  private reopening: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readBytes = CUT_READ_BYTES;

  constructor(readonly name: string, private readonly blob: Blob) {}

  static async open(file: Blob, name: string, onProgress: Progress, signal?: AbortSignal): Promise<{ session: CutSession; note: string | null }> {
    const { blob, note } = await fitForUpload(file, name, (s) => onProgress("Réduction du WAV avant l’envoi…", s));
    const session = new CutSession(name, blob);
    try {
      await session.upload(onProgress, signal);
      const peaks = new Uint8Array(session.info.peakCount);
      for (let off = 0; off < peaks.length; ) {
        const { body } = await call({ phase: "peaks", uploadId: session.id, offset: off }, { signal });
        if (!body.length) break;
        peaks.set(body.subarray(0, peaks.length - off), off);
        off += body.length;
      }
      session.peaks = peaks;
      return { session, note };
    } catch (err) {
      session.close();
      throw err;
    }
  }

  private async upload(onProgress: Progress, signal?: AbortSignal) {
    for (const size of [CLIENT_UPLOAD_BYTES, CHUNK_RETRY_BYTES, MIN_UPLOAD_BYTES]) {
      this.id = newHistoryId("cut");
      try {
        return await this.send(size, onProgress, signal);
      } catch (err) {
        if (statusOf(err) !== 413 || size === MIN_UPLOAD_BYTES) throw err;
        this.close();
      }
    }
  }

  private async send(size: number, onProgress: Progress, signal?: AbortSignal) {
    const uploadId = this.id;
    const total = Math.ceil(this.blob.size / size);
    let lanes = lanesFor();
    let sent = 0;
    const stage = async (i: number) => {
      const a = i * size;
      const bytes = await this.blob.slice(a, Math.min(this.blob.size, a + size)).arrayBuffer();
      if (bytes.byteLength !== Math.min(size, this.blob.size - a)) throw new Error("Lecture du fichier interrompue. Rouvrez-le.");
      await call(
        { phase: "stage", uploadId, chunkIndex: i, chunkTotal: total, name: this.name },
        { audio: new Blob([bytes], { type: "application/octet-stream" }), signal, onRetry: () => (lanes = 1) },
      );
    };
    const one = async (i: number) => {
      await stage(i);
      sent++;
      onProgress(`Envoi du fichier ${Math.round((sent / total) * 100)} %…`, sent / total);
    };
    onProgress("Envoi du fichier…", 0);
    await one(0);
    await pool(total - 1, () => lanes, (i) => one(i + 1));

    onProgress("Calcul de la forme d’onde…", null);
    let step = 0;
    for (let repairs = 0; ; ) {
      let r: Analyzed;
      try {
        r = (await call<Analyzed>({ phase: "analyze", uploadId, step }, { signal, attempts: 4 })).head;
      } catch (err) {
        const missing = codeOf(err)?.match(/^missing:(\d+)$/);
        if (!missing || ++repairs > 5) throw err;
        await stage(Number(missing[1]));
        continue;
      }
      if (r.done) {
        this.info = r.info;
        return;
      }
      step = r.step;
      onProgress(`Calcul de la forme d’onde · ${Math.round(r.analyzedSec / 60)} min…`, r.guessSec ? Math.min(0.99, r.analyzedSec / r.guessSec) : null);
    }
  }

  /** The server forgets idle files; send this one again when that happens. */
  private async live<T>(fn: () => Promise<T>, onProgress: Progress, signal?: AbortSignal): Promise<T> {
    if (this.reopening) await this.reopening;
    const used = this.id;
    try {
      return await fn();
    } catch (err) {
      if (codeOf(err) !== "expired") throw err;
      if (used === this.id && !this.reopening) {
        this.reopening = this.upload((m, s) => onProgress(`Renvoi du fichier · ${m}`, s), signal).finally(() => (this.reopening = null));
      }
      await this.reopening;
      return fn();
    }
  }

  /** Cut one piece on the server and fetch it. Pieces are cut one after another. */
  cut(startMs: number, endMs: number, format: CutTarget, onProgress: Progress, signal?: AbortSignal): Promise<CutFile> {
    const job = this.queue.then(() => this.live(() => this.cutOnce(startMs, endMs, format, onProgress, signal), onProgress, signal));
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async cutOnce(startMs: number, endMs: number, format: CutTarget, onProgress: Progress, signal?: AbortSignal): Promise<CutFile> {
    const base = { uploadId: this.id, cutId: newHistoryId("piece") };
    const fields: Fields = { ...base, phase: "cut", startMs: Math.round(startMs), endMs: Math.round(endMs), format };
    onProgress("Découpe…", null);
    let step = 0;
    let r: Reply<CutProgress>;
    for (;;) {
      r = await call<CutProgress>(Object.assign(fields, { step }), {
        signal,
        attempts: 4,
        onRetry: (err) => {
          if (codeOf(err) === "slow" || statusOf(err) === 504 || (err instanceof Error && err.name === "TimeoutError")) fields.careful = 1;
        },
      });
      if (r.head.done) break;
      step = r.head.step;
      onProgress(`Découpe ${Math.round(r.head.share * 100)} %…`, r.head.share);
    }
    const { size, header, mime, ext, note } = r.head;
    const parts: BlobPart[] = header ? [fromBase64(header) as BlobPart] : [];
    parts.push(new Blob([r.body as BlobPart]));
    const first = r.body.length;
    if (first < size) {
      const span = CUT_READ_BYTES;
      const got: Blob[] = [];
      let received = first;
      let lanes = lanesFor();
      const onRetry = (err: unknown) => {
        lanes = 1;
        if (err instanceof GatewayError) this.readBytes = Math.max(64 * 1024, this.readBytes / 2);
      };
      await pool(Math.ceil((size - first) / span), () => lanes, async (i) => {
        const from = first + i * span;
        const to = Math.min(size, from + span);
        const bits: Blob[] = [];
        for (let off = from; off < to; ) {
          const { body } = await call({ ...base, phase: "read", offset: off, len: Math.min(this.readBytes, to - off) }, { signal, onRetry });
          if (!body.length) throw new Error("Téléchargement incomplet. Relancez l’export.");
          bits.push(new Blob([body as BlobPart]));
          off += body.length;
          received += body.length;
          onProgress(`Récupération ${Math.round((received / size) * 100)} %…`, received / size);
        }
        got[i] = new Blob(bits);
      });
      parts.push(...got);
    }
    const blob = new Blob(parts, { type: mime });
    if (blob.size < size) throw new Error("Téléchargement incomplet. Relancez l’export.");
    return { blob, ext, mime, note };
  }

  async preview(startMs: number, signal?: AbortSignal): Promise<Blob> {
    const { body } = await this.live(() => call({ phase: "preview", uploadId: this.id, startMs: Math.round(startMs) }, { signal, attempts: 3 }), () => undefined, signal);
    return new Blob([body as BlobPart], { type: "audio/mpeg" });
  }

  ping() {
    if (this.id) void once({ phase: "ping", uploadId: this.id }, null).catch(() => undefined);
  }

  close() {
    if (this.id) void once({ phase: "done", uploadId: this.id }, null).catch(() => undefined);
  }
}
