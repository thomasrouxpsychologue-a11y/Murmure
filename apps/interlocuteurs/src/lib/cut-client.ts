/** Browser side of /decoupe. All decoding and cutting happen on the server. */

import { apiFetch, isAuthSessionError } from "./api-fetch";
import { isAppleWebKit } from "./audio-file";
import {
  CHUNK_RETRY_BYTES,
  CLIENT_UPLOAD_BYTES,
  MAX_AUDIO_SECONDS,
  MAX_AUDIO_TOLERANCE_SECONDS,
  MIN_UPLOAD_BYTES,
  sizeCap,
  STAGE_TOTAL_BYTES,
  UPLOAD_MAX_BYTES,
  UPLOAD_PARALLEL,
  UPLOAD_PARALLEL_WEBKIT,
  WHOLE_COPY_BYTES,
} from "./audio-limits";
import { prepareClientWhisperParts } from "./client-audio-chunk";
import { detectSurface } from "./cut-handoff";
import { CUT_DESKTOP_EXPORT_BYTES, CUT_MIN_READ_BYTES, CUT_MOBILE_EXPORT_BYTES, CUT_READ_BYTES, decodeFrame, type CutProgress, type CutSourceInfo, type CutTarget } from "./cut-plan";
import { newHistoryId } from "./history-types";
import { dropSlices } from "./slice-store";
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
const aborted = () => new DOMException("Découpe arrêtée.", "AbortError");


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
      if (!again || attempt >= (limited ? Math.max(max + 5, 10) : max)) throw err;
      opts.onRetry?.(err);
      await new Promise<void>((resolve, reject) => {
        const stop = () => reject(aborted());
        if (opts.signal?.aborted) return stop();
        opts.signal?.addEventListener("abort", stop, { once: true });
        void backoff(attempt, limited ? 3_000 : 600).then(() => {
          opts.signal?.removeEventListener("abort", stop);
          resolve();
        }, reject);
      });
    }
  }
}

async function pool(count: number, lanes: () => number, fn: (i: number) => Promise<void>, signal?: AbortSignal) {
  let next = 0;
  let failure: { err: unknown } | null = null;
  await Promise.all(
    Array.from({ length: Math.min(lanes(), count) }, async (_, lane) => {
      while (!failure && next < count && lane < lanes()) {
        if (signal?.aborted) {
          failure ??= { err: aborted() };
          return;
        }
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

/** Exported audio this device may hold in memory. */
export function exportBudget(): number {
  if (typeof navigator === "undefined") return CUT_MOBILE_EXPORT_BYTES;
  const handheld = detectSurface() !== "desktop" || (isAppleWebKit() && navigator.maxTouchPoints > 1);
  return handheld ? CUT_MOBILE_EXPORT_BYTES : CUT_DESKTOP_EXPORT_BYTES;
}

/** Bytes to upload, read one slice at a time. */
type Upload = { size: number; read: (from: number, to: number) => Promise<ArrayBuffer>; drop?: () => Promise<void> };

const uploadOf = (blob: Blob): Upload => ({ size: blob.size, read: (a, b) => blob.slice(a, b).arrayBuffer() });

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

/** A mono 16-bit copy of a WAV, computed slice by slice as it is uploaded and never held whole. */
function reducedWav(file: Blob, info: WavInfo, frames: number, rate: number): Upload {
  const ratio = info.sampleRate / rate;
  const outFrames = Math.floor(frames / ratio);
  const header = pcmHeader(outFrames * 2, rate);
  const step = info.bitsPerSample / 8;
  const sourceAt = (o: number) => Math.min(frames, Math.floor(o * ratio));
  return {
    size: 44 + outFrames * 2,
    read: async (from, to) => {
      const out = new Uint8Array(to - from);
      if (from < 44) out.set(header.subarray(from, Math.min(44, to)));
      const first = Math.max(0, Math.floor((from - 44) / 2));
      const last = Math.max(first, Math.ceil((to - 44) / 2));
      const pcm = new Uint8Array((last - first) * 2);
      const dst = new DataView(pcm.buffer);
      const per = Math.max(1, Math.floor((1024 * 1024) / info.blockAlign / ratio));
      for (let o = first; o < last; o += per) {
        const end = Math.min(last, o + per);
        const base = sourceAt(o);
        const a = info.dataStart + base * info.blockAlign;
        const b = info.dataStart + Math.max(base + 1, sourceAt(end)) * info.blockAlign;
        const v = new DataView(await file.slice(a, b).arrayBuffer());
        if (v.byteLength !== b - a) throw new Error("Lecture du fichier interrompue. Rouvrez-le.");
        for (let i = o; i < end; i++) {
          const lo = sourceAt(i) - base;
          const hi = Math.max(lo + 1, sourceAt(i + 1) - base);
          let sum = 0;
          for (let f = lo; f < hi; f++) for (let c = 0; c < info.channels; c++) sum += sampleAt(v, f * info.blockAlign + c * step, info);
          const x = Math.round(sum / ((hi - lo) * info.channels));
          dst.setInt16((i - first) * 2, Number.isFinite(x) ? Math.max(-32768, Math.min(32767, x)) : 0, true);
        }
      }
      const skip = Math.max(0, from - 44 - first * 2);
      const at = Math.min(out.length, Math.max(0, 44 - from));
      out.set(pcm.subarray(skip, skip + out.length - at), at);
      return out.buffer;
    },
  };
}

/**
 * A PCM WAV above the upload cap is reduced here, window by window in plain JS,
 * to the best mono quality that fits. Other files go up untouched.
 */
export async function fitForUpload(file: Blob, name: string, onProgress?: (share: number) => void): Promise<{ upload: Upload; note: string | null }> {
  const mb = Math.round(file.size / (1024 * 1024));
  const cap = sizeCap(STAGE_TOTAL_BYTES);
  if (file.size <= STAGE_TOTAL_BYTES) return { upload: uploadOf(file), note: null };
  const info = parseWavInfo(new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer()));
  if (!canReduceWav(info) || file.size > UPLOAD_MAX_BYTES) {
    throw new Error(`Fichier trop volumineux (${mb} Mo, max ${cap}). Exportez-le en MP3 ou M4A avant de l’ouvrir.`);
  }
  const available = file.size - info.dataStart;
  const frames = Math.floor((info.dataSize > 0 && info.dataSize <= available ? info.dataSize : available) / info.blockAlign);
  const seconds = frames / info.sampleRate;
  if (seconds > MAX_AUDIO_SECONDS + MAX_AUDIO_TOLERANCE_SECONDS) throw new Error(`Enregistrement trop long (max ${MAX_AUDIO_SECONDS / 3600} h).`);

  const rate = [48000, 44100, 32000, 24000, 22050, 16000].find((r) => r <= info.sampleRate && seconds * r * 2 + 44 <= STAGE_TOTAL_BYTES);
  if (!rate) {
    const r = await prepareClientWhisperParts(file, name, { onProgress: (p) => onProgress?.(p.index / p.total) });
    const each = r.parts[0]!.size;
    const upload: Upload = {
      size: r.parts.reduce((n, p) => n + p.size, 0),
      drop: () => dropSlices(r.parts),
      read: async (from, to) => {
        const out = new Uint8Array(to - from);
        for (let at = from; at < to; ) {
          const i = Math.floor(at / each);
          const b = new Uint8Array(await r.parts[i]!.arrayBuffer()).subarray(at - i * each, to - i * each);
          if (!b.length) break;
          out.set(b, at - from);
          at += b.length;
        }
        return out.buffer;
      },
    };
    return { upload, note: `WAV de ${mb} Mo réduit en 16 kHz mono compressé pour tenir sous ${cap}.` };
  }

  return { upload: reducedWav(file, info, frames, rate), note: `WAV de ${mb} Mo réduit en ${String(rate / 1000).replace(".", ",")} kHz mono pour tenir sous ${cap}.` };
}

/* ---------- Session ---------- */

export type Progress = (message: string, share: number | null) => void;

type Analyzed = { done: false; step: number; analyzedSec: number; guessSec: number | null; wait?: boolean; indexing?: boolean } | { done: true; info: CutSourceInfo };

function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export type CutFile = { blob: Blob; ext: string; mime: string; note?: string };
/** The whole export a piece belongs to: its length, its memory budget and what is left of it. */
export type CutBatch = { spanMs: number; maxBytes: number; left: number };

export class CutSession {
  id = "";
  info!: CutSourceInfo;
  peaks = new Uint8Array(0);
  private reopening: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readBytes = CUT_READ_BYTES;

  constructor(readonly name: string, private readonly blob: Upload) {}

  /** Ask for less per response when one did not get through. */
  private shrink = (err: unknown) => {
    if (!(err instanceof CutError)) this.readBytes = Math.max(CUT_MIN_READ_BYTES, this.readBytes / 2);
  };

  static async open(file: Blob, name: string, onProgress: Progress, signal?: AbortSignal): Promise<{ session: CutSession; note: string | null }> {
    const { upload, note } = await fitForUpload(file, name, (s) => onProgress("Réduction du WAV avant l’envoi…", s));
    const session = new CutSession(name, upload);
    try {
      await session.upload(onProgress, signal);
      const peaks = new Uint8Array(session.info.peakCount);
      for (let off = 0; off < peaks.length; ) {
        const fields = { phase: "peaks", uploadId: session.id, offset: off, len: session.readBytes };
        const { body } = await call(fields, {
          signal,
          onRetry: (err) => {
            session.shrink(err);
            fields.len = session.readBytes;
          },
        });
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
        this.release();
      }
    }
  }

  private async send(size: number, onProgress: Progress, signal?: AbortSignal) {
    const uploadId = this.id;
    const total = Math.ceil(this.blob.size / size);
    let lanes = lanesFor();
    let sent = 0;
    const attempts = this.blob.size > WHOLE_COPY_BYTES ? 10 : undefined;
    const stage = async (i: number) => {
      const a = i * size;
      const bytes = await this.blob.read(a, Math.min(this.blob.size, a + size));
      if (bytes.byteLength !== Math.min(size, this.blob.size - a)) throw new Error("Lecture du fichier interrompue. Rouvrez-le.");
      await call(
        { phase: "stage", uploadId, chunkIndex: i, chunkTotal: total, name: this.name },
        { audio: new Blob([bytes], { type: "application/octet-stream" }), signal, attempts, onRetry: () => (lanes = 1) },
      );
    };
    const one = async (i: number) => {
      await stage(i);
      sent++;
      onProgress(`Envoi du fichier ${Math.round((sent / total) * 100)} %…`, sent / total);
    };
    onProgress("Envoi du fichier…", 0);
    await one(0);
    await pool(total - 1, () => lanes, (i) => one(i + 1), signal);

    onProgress("Calcul de la forme d’onde…", null);
    let step = 0;
    let force = 0;
    let waits = 0;
    for (let repairs = 0; ; ) {
      let r: Analyzed;
      try {
        r = (await call<Analyzed>({ phase: "analyze", uploadId, step, force }, { signal, attempts: 4 })).head;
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
      waits = r.wait && !r.indexing ? waits + 1 : 0;
      force = waits > 6 ? 1 : 0;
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
  cut(startMs: number, endMs: number, format: CutTarget, onProgress: Progress, signal?: AbortSignal, batch?: CutBatch): Promise<CutFile> {
    const job = this.queue.then(() => this.live(() => this.cutOnce(startMs, endMs, format, onProgress, signal, batch), onProgress, signal));
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async cutOnce(startMs: number, endMs: number, format: CutTarget, onProgress: Progress, signal?: AbortSignal, batch?: CutBatch): Promise<CutFile> {
    const base = { uploadId: this.id, cutId: newHistoryId("piece") };
    const maxBytes = batch?.maxBytes ?? exportBudget();
    const fields: Fields = {
      ...base, phase: "cut", startMs: Math.round(startMs), endMs: Math.round(endMs), format,
      spanMs: Math.round(batch?.spanMs ?? endMs - startMs), maxBytes, len: this.readBytes, force: 0, stream: 1, have: 0,
    };
    const checkSize = (size: number) => {
      // Copies keep the source's size, which may sit right at the limit.
      if (format !== "import" && size > (batch?.left ?? maxBytes) + 8 * 1024 * 1024) {
        throw new Error(`Export trop volumineux pour cet appareil (max ${sizeCap(maxBytes)}). Exportez les morceaux un par un ou choisissez MP3.`);
      }
    };
    const fetchRange = async (first: number, size: number, onBytes: (n: number) => void): Promise<Blob[]> => {
      const span = CUT_READ_BYTES;
      const got: Blob[] = [];
      let lanes = lanesFor();
      await pool(Math.ceil((size - first) / span), () => lanes, async (i) => {
        const from = first + i * span;
        const to = Math.min(size, from + span);
        const bits: Blob[] = [];
        for (let off = from; off < to; ) {
          const ask = { ...base, phase: "read", offset: off, len: Math.min(this.readBytes, to - off) };
          const { body } = await call(ask, {
            signal,
            attempts: size > WHOLE_COPY_BYTES ? 10 : undefined,
            onRetry: (err) => {
              lanes = 1;
              this.shrink(err);
              ask.len = Math.min(this.readBytes, to - off);
            },
          });
          if (!body.length) throw new Error("Téléchargement incomplet. Relancez l’export.");
          bits.push(new Blob([body as BlobPart]));
          off += body.length;
          onBytes(body.length);
        }
        got[i] = bits.length === 1 ? bits[0]! : new Blob(bits);
      }, signal);
      return got;
    };
    onProgress("Découpe…", null);
    let step = 0;
    let waits = 0;
    let r: Reply<CutProgress>;
    // Large pieces arrive while they are cut, so the server holds only a stretch of them.
    const streamed: Blob[] = [];
    let have = 0;
    for (;;) {
      r = await call<CutProgress>(Object.assign(fields, { step, have }), {
        signal,
        attempts: have ? 6 : 4,
        onRetry: (err) => {
          if (codeOf(err) === "slow" || statusOf(err) === 504 || (err instanceof Error && err.name === "TimeoutError")) fields.careful = 1;
          else if (err instanceof GatewayError) {
            this.shrink(err);
            fields.len = this.readBytes;
          }
        },
      });
      if (r.head.done) break;
      const ready = r.head.ready ?? 0;
      if (ready > have) {
        checkSize(ready);
        const share = r.head.share;
        streamed.push(new Blob(await fetchRange(have, ready, () => undefined)));
        have = ready;
        onProgress(`Découpe ${Math.round(share * 100)} %…`, share);
      }
      waits = r.head.step === step && !r.head.indexing ? waits + 1 : 0;
      if (waits > 20) throw new Error("La découpe n’avance plus. Relancez l’export.");
      if (waits > 1) await backoff(1, 500);
      fields.force = waits > 6 ? 1 : 0;
      step = r.head.step;
      onProgress(`Découpe ${Math.round(r.head.share * 100)} %…`, r.head.share);
    }
    checkSize(r.head.size);
    const { size, header, mime, ext, note } = r.head;
    const parts: BlobPart[] = header ? [fromBase64(header) as BlobPart] : [];
    if (have) parts.push(...streamed);
    else parts.push(new Blob([r.body as BlobPart]));
    const first = have || r.body.length;
    if (first < size) {
      let received = first;
      parts.push(
        ...(await fetchRange(first, size, (n) => {
          received += n;
          onProgress(`Récupération ${Math.round((received / size) * 100)} %…`, received / size);
        })),
      );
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

  private release() {
    if (this.id) void once({ phase: "done", uploadId: this.id }, null).catch(() => undefined);
  }

  close() {
    this.release();
    void this.blob.drop?.();
  }
}
