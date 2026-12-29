/**
 * Server-side voice embeddings (WeSpeaker ResNet34) used to recognise the
 * same voice across parts of one import. Inference runs in a worker thread so
 * it never blocks other requests. Any failure yields no embeddings and the
 * import keeps the engine's own labels.
 */

import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { PCM_RATE } from "./audio-limits";
import type { Voice } from "./link-speakers";
import { packVoice, type VoiceWindow } from "./turn-refinement";

/** Longest audio embedded per voice; cost grows linearly with it. */
const MAX_VOICE_SEC = 4;
const MIN_VOICE_SEC = 0.8;
const MAX_VOICES = 6;
const BUDGET_MS = 8_000;
const WINDOW_SEC = 2;
const WINDOW_HOP_SEC = 1;

const FRAME = 400;
const HOP = 160;
const NFFT = 512;
const MELS = 80;

const hamming = Float64Array.from({ length: FRAME }, (_, i) => 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (FRAME - 1)));
const mel = (f: number) => 1127 * Math.log(1 + f / 700);
const banks = (() => {
  const lo = mel(20);
  const step = (mel(PCM_RATE / 2) - lo) / (MELS + 1);
  return Array.from({ length: MELS }, (_, m) => {
    const a = lo + m * step;
    const bins: number[] = [];
    const weights: number[] = [];
    for (let k = 0; k < NFFT / 2; k++) {
      const f = mel((k * PCM_RATE) / NFFT);
      const w = Math.min((f - a) / step, (a + 2 * step - f) / step);
      if (w > 0) {
        bins.push(k);
        weights.push(w);
      }
    }
    return { bins, weights };
  });
})();
const cosT = Float64Array.from({ length: NFFT / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / NFFT));
const sinT = Float64Array.from({ length: NFFT / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / NFFT));
const rev = Uint16Array.from({ length: NFFT }, (_, i) => {
  let r = 0;
  for (let b = 0; b < 9; b++) r |= ((i >> b) & 1) << (8 - b);
  return r;
});

function fft(re: Float64Array, im: Float64Array) {
  for (let i = 0; i < NFFT; i++) {
    const j = rev[i]!;
    if (i < j) {
      const t = re[i]!;
      re[i] = re[j]!;
      re[j] = t;
    }
  }
  for (let len = 2; len <= NFFT; len <<= 1) {
    const half = len >> 1;
    const stride = NFFT / len;
    for (let i = 0; i < NFFT; i += len) {
      for (let k = 0; k < half; k++) {
        const wr = cosT[k * stride]!;
        const wi = sinT[k * stride]!;
        const a = i + k;
        const b = a + half;
        const tr = re[b]! * wr - im[b]! * wi;
        const ti = re[b]! * wi + im[b]! * wr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
      }
    }
  }
}

/** Mean-normalised Kaldi log-mel filterbank of int16-scaled samples. */
export function fbank(x: Float32Array): { data: Float32Array; frames: number } {
  const frames = Math.max(0, 1 + Math.floor((x.length - FRAME) / HOP));
  const data = new Float32Array(frames * MELS);
  const re = new Float64Array(NFFT);
  const im = new Float64Array(NFFT);
  const mean = new Float64Array(MELS);
  for (let f = 0; f < frames; f++) {
    const at = f * HOP;
    let dc = 0;
    for (let i = 0; i < FRAME; i++) dc += x[at + i]!;
    dc /= FRAME;
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < FRAME; i++) {
      const cur = x[at + i]! - dc;
      const prev = i ? x[at + i - 1]! - dc : cur;
      re[i] = (cur - 0.97 * prev) * hamming[i]!;
    }
    fft(re, im);
    for (let m = 0; m < MELS; m++) {
      const { bins, weights } = banks[m]!;
      let v = 0;
      for (let k = 0; k < bins.length; k++) {
        const b = bins[k]!;
        v += weights[k]! * (re[b]! * re[b]! + im[b]! * im[b]!);
      }
      const l = Math.log(Math.max(v, 1.1920929e-7));
      data[f * MELS + m] = l;
      mean[m] = mean[m]! + l;
    }
  }
  for (let i = 0; i < data.length; i++) data[i] = data[i]! - mean[i % MELS]! / frames;
  return { data, frames };
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const ready = (async () => {
  const ort = require(workerData.ort);
  ort.env.wasm.numThreads = workerData.threads;
  ort.env.logLevel = "error";
  ort.env.wasm.wasmBinary = fs.readFileSync(workerData.wasm);
  const session = await ort.InferenceSession.create(new Uint8Array(fs.readFileSync(workerData.model)), { logSeverityLevel: 3 });
  return { ort, session };
})();
ready.catch(() => undefined);
let chain = Promise.resolve();
parentPort.on("message", ({ id, data, frames }) => {
  chain = chain.then(async () => {
    try {
      const { ort, session } = await ready;
      const out = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", data, [1, frames, 80]) });
      parentPort.postMessage({ id, out: Array.from(out[session.outputNames[0]].data) });
    } catch (err) {
      parentPort.postMessage({ id, error: String(err && err.message || err) });
    }
  });
});
`;

type Engine = {
  worker: Worker;
  next: number;
  pending: Map<number, (out: number[] | null) => void>;
};
const state = ((globalThis as { voiceEngine?: { engine?: Engine; broken?: boolean } }).voiceEngine ??= {});

function disable(reason: string) {
  if (!state.broken) console.warn("voice embeddings unavailable", reason);
  state.broken = true;
  const e = state.engine;
  state.engine = undefined;
  if (e) {
    for (const done of e.pending.values()) done(null);
    e.pending.clear();
    void e.worker.terminate();
  }
}

function engine(): Engine | null {
  if (state.engine) return state.engine;
  if (state.broken) return null;
  const root = process.cwd();
  const dist = join(root, "node_modules", "onnxruntime-web", "dist");
  const files = {
    ort: join(dist, "ort.node.min.js"),
    wasm: join(dist, "ort-wasm-simd-threaded.wasm"),
    model: join(root, "models", "wespeaker-resnet34.onnx"),
  };
  const missing = Object.values(files).find((f) => !existsSync(f));
  if (missing) {
    disable(`missing ${missing}`);
    return null;
  }
  try {
    const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { ...files, threads: Math.min(2, availableParallelism()) }, execArgv: [] });
    const e: Engine = { worker, next: 0, pending: new Map() };
    worker.on("message", (m: { id: number; out?: number[]; error?: string }) => {
      if (m.error) return disable(m.error);
      e.pending.get(m.id)?.(m.out ?? null);
      e.pending.delete(m.id);
      if (!e.pending.size) worker.unref();
    });
    worker.on("error", (err) => disable(err.message));
    worker.on("exit", () => {
      if (state.engine === e) disable("worker exited");
    });
    worker.unref();
    state.engine = e;
    return e;
  } catch (err) {
    disable(err instanceof Error ? err.message : "worker");
    return null;
  }
}

function embed(x: Float32Array): Promise<number[] | null> {
  const e = engine();
  if (!e) return Promise.resolve(null);
  const { data, frames } = fbank(x);
  return new Promise((resolve) => {
    const id = e.next++;
    e.pending.set(id, resolve);
    e.worker.ref();
    e.worker.postMessage({ id, data, frames });
  });
}

type Span = { speaker: string; start?: number; end?: number };

/** Up to MAX_VOICE_SEC of one voice, taken from the middle of its longest turns. */
function sampleOf(view: DataView, total: number, spans: Span[]): { x: Float32Array; sec: number } {
  const timed = spans
    .filter((s) => s.start != null && s.end != null && s.end > s.start)
    .sort((a, b) => b.end! - b.start! - (a.end! - a.start!));
  const sec = timed.reduce((n, s) => n + s.end! - s.start!, 0);
  const cap = MAX_VOICE_SEC * PCM_RATE;
  const x = new Float32Array(cap);
  let n = 0;
  for (const s of timed) {
    if (n >= cap) break;
    const a = Math.max(0, Math.floor(s.start! * PCM_RATE));
    const b = Math.min(total, Math.floor(s.end! * PCM_RATE));
    const len = Math.min(b - a, cap - n);
    if (len <= 0) continue;
    const from = a + Math.floor((b - a - len) / 2);
    for (let i = 0; i < len; i++) x[n++] = view.getInt16((from + i) * 2, true);
  }
  return { x: x.subarray(0, n), sec };
}

/** One unit-length embedding per speaker label that has enough speech. */
export async function voiceEmbeddings(pcm: Uint8Array, segments: Span[], budgetMs = BUDGET_MS): Promise<Record<string, Voice>> {
  if (process.env.VOICE_EMBEDDINGS === "off" || budgetMs <= 0) return {};
  const deadline = Date.now() + Math.min(BUDGET_MS, budgetMs);
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const total = Math.floor(pcm.length / 2);
  const by = new Map<string, Span[]>();
  for (const s of segments) by.set(s.speaker, [...(by.get(s.speaker) ?? []), s]);
  const samples = [...by]
    .map(([speaker, spans]) => ({ speaker, ...sampleOf(view, total, spans) }))
    .filter((s) => s.x.length >= MIN_VOICE_SEC * PCM_RATE)
    .sort((a, b) => b.sec - a.sec)
    .slice(0, MAX_VOICES);

  const out: Record<string, Voice> = {};
  for (const s of samples) {
    const vec = await embedWithin(s.x, deadline - Date.now());
    if (!vec) break;
    const norm = Math.hypot(...vec);
    if (!norm || !Number.isFinite(norm)) continue;
    out[s.speaker] = { vec: vec.map((v) => Math.round((v / norm) * 1000) / 1000) };
  }
  return out;
}

async function embedWithin(x: Float32Array, ms: number): Promise<number[] | null> {
  if (ms <= 0) return null;
  let timer: NodeJS.Timeout | undefined;
  const vec = await Promise.race([
    embed(x),
    new Promise<null>((r) => {
      timer = setTimeout(() => r(null), ms);
    }),
  ]);
  clearTimeout(timer);
  return vec;
}

export type VoiceScan = {
  /** Stop scanning and return the windows computed so far. */
  finish: (boundaries?: number[], extraMs?: number) => Promise<VoiceWindow[]>;
};

/**
 * Embed short windows across a part while its transcription runs. Windows are
 * taken two seconds apart first, then filled in, so a scan cut short still
 * covers the whole part. `finish` may spend a little more time near the given
 * speaker changes.
 */
export function scanVoices(pcm: Uint8Array, budgetMs: number): VoiceScan {
  const done: VoiceWindow[] = [];
  const total = Math.floor(pcm.length / 2);
  const length = total / PCM_RATE;
  if (process.env.VOICE_EMBEDDINGS === "off" || length < MIN_VOICE_SEC) return { finish: async () => [] };
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);

  const grid: number[] = [];
  for (let t = 0; t === 0 || t + WINDOW_HOP_SEC < length; t += WINDOW_HOP_SEC) grid.push(Math.max(0, Math.min(t, length - WINDOW_SEC)));
  const starts = [...new Set(grid)];
  let queue = [0, 2, 1, 3].flatMap((phase) => starts.filter((_, i) => i % 4 === phase));
  let deadline = Date.now() + budgetMs;
  let halt = () => {};

  const run = async () => {
    while (queue.length && Date.now() < deadline) {
      const start = queue.shift()!;
      const end = Math.min(length, start + WINDOW_SEC);
      const a = Math.floor(start * PCM_RATE);
      const x = new Float32Array(Math.min(total, Math.floor(end * PCM_RATE)) - a);
      let energy = 0;
      for (let i = 0; i < x.length; i++) {
        x[i] = view.getInt16((a + i) * 2, true);
        energy += x[i]! * x[i]!;
      }
      if (Math.sqrt(energy / x.length) < 30) continue;
      const vec = await Promise.race([
        embedWithin(x, deadline - Date.now()),
        new Promise<null>((r) => {
          halt = () => r(null);
        }),
      ]);
      if (!vec) {
        queue.unshift(start);
        return;
      }
      const v = packVoice(vec);
      if (v) done.push({ t: Math.round(start * 100) / 100, d: Math.round((end - start) * 100) / 100, v });
    }
  };
  let running = run().catch(() => undefined);

  return {
    finish: async (boundaries = [], extraMs = 0) => {
      deadline = 0;
      halt();
      await running;
      if (extraMs > 0 && boundaries.length && queue.length) {
        queue = queue.filter((s) => boundaries.some((b) => Math.abs(b - (s + WINDOW_SEC / 2)) <= 3));
        deadline = Date.now() + extraMs;
        running = run().catch(() => undefined);
        await running;
      }
      return done.sort((p, q) => p.t - q.t);
    },
  };
}

/** Unit-length embedding of one stretch of PCM, or null when unavailable or late. */
export async function embedClip(pcm: Uint8Array, budgetMs: number): Promise<number[] | null> {
  if (process.env.VOICE_EMBEDDINGS === "off" || budgetMs <= 0) return null;
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const x = new Float32Array(Math.floor(pcm.length / 2));
  if (x.length < MIN_VOICE_SEC * PCM_RATE) return null;
  for (let i = 0; i < x.length; i++) x[i] = view.getInt16(i * 2, true);
  const vec = await embedWithin(x, budgetMs);
  const norm = vec ? Math.hypot(...vec) : 0;
  return vec && norm && Number.isFinite(norm) ? vec.map((v) => v / norm) : null;
}
