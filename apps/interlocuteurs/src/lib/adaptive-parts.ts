/**
 * Choose how much audio one diarization call gets so that the whole import
 * ends soonest, within the speed OpenAI has shown so far, and drive the calls.
 */

import { CHUNK_OVERLAP_SECONDS, REQUEST_BUDGET_MS } from "./audio-limits";

/** Time of one call that does not depend on the audio length. */
const FIXED_SEC = 1.5;
/** Share of the available time a planned call is expected to use. */
const TARGET_SHARE = 0.8;
/** A call may run this much over the target to save one split. */
const SLACK = 1.05;
/**
 * Longest audio planned per call. Up to about this length the model works in
 * one pass, which is quicker and cheaper per second than longer calls.
 */
export const PREFERRED_WINDOW_SEC = 26;
/** Shortest audio planned only to keep every lane busy. */
const MIN_EVEN_SEC = 16;
/** Seconds of work per second of audio assumed before any call. */
const TYPICAL_RATE = 0.4;
/** Time one request spends outside the diarization call. */
const OVERHEAD_SEC = 1;
/** Shortest audio planned from the measured speed. */
const MIN_WINDOW_SEC = 8;
/** Shortest piece a slow call is cut into. */
const MIN_SPLIT_SEC = 5;
/** Recent calls the estimate rests on. */
const MEMORY = 6;
/** A call cut off before answering is assumed to have needed this much more. */
const CUT_OFF_FACTOR = 1.3;
/** After a cut-off call, the same audio is sent in pieces at most this share of it. */
const AFTER_CUT_OFF = 0.5;
const DEFAULT_BUDGET_SEC = (REQUEST_BUDGET_MS - 500) / 1000;
const HALF = CHUNK_OVERLAP_SECONDS / 2;

const rateOf = (audioSec: number, tookSec: number) => Math.max(0.05, (tookSec - FIXED_SEC) / audioSec);

export class PartPacing {
  private rates: number[] = [];
  /** Lower bounds from calls that were cut off; real answers soon replace them. */
  private guesses: number[] = [];
  private budget = DEFAULT_BUDGET_SEC;

  private note(budgetSec?: number) {
    if (budgetSec && budgetSec > 5) this.budget = budgetSec;
  }

  /** `audioSec` of audio was diarized in `tookSec`. */
  measured(audioSec: number, tookSec: number, budgetSec?: number) {
    this.note(budgetSec);
    if (!(audioSec >= 3) || !(tookSec > 0)) return;
    this.rates.push(rateOf(audioSec, tookSec));
    if (this.rates.length > MEMORY) this.rates.shift();
    this.guesses.shift();
  }

  /** A call on `audioSec` gave nothing within `tookSec`. */
  cutOff(audioSec: number, tookSec: number, budgetSec?: number) {
    this.note(budgetSec);
    if (!(audioSec >= 3) || !(tookSec > 0)) return;
    this.guesses.push(rateOf(audioSec, tookSec * CUT_OFF_FACTOR));
    if (this.guesses.length > 2) this.guesses.shift();
  }

  /** Seconds of work per second of audio, or undefined before any call. */
  rate(): number | undefined {
    if (!this.rates.length && !this.guesses.length) return undefined;
    // The median ignores one unusually slow call; the mean keeps some caution.
    const sorted = [...this.rates, ...this.guesses].sort((x, y) => x - y);
    const mid = (sorted.length - 1) / 2;
    const median = (sorted[Math.floor(mid)]! + sorted[Math.ceil(mid)]!) / 2;
    const mean = sorted.reduce((n, r) => n + r, 0) / sorted.length;
    const rate = (2 * median + mean) / 3;
    return this.guesses.length ? Math.max(rate, this.guesses.at(-1)!) : rate;
  }

  /** Longest audio to send in the next call. */
  windowSec(): number {
    const rate = this.rate();
    if (!rate) return PREFERRED_WINDOW_SEC;
    const sec = (this.budget * TARGET_SHARE - FIXED_SEC) / rate;
    return Math.min(PREFERRED_WINDOW_SEC, Math.max(MIN_WINDOW_SEC, sec));
  }

  /** Expected seconds one request on `audioSec` takes. */
  costSec(audioSec: number): number {
    return OVERHEAD_SEC + FIXED_SEC + (this.rate() ?? TYPICAL_RATE) * audioSec;
  }
}

/**
 * One stretch of the recording between two cuts, in milliseconds.
 * The server adds half an overlap on each inner side.
 */
export type PartWindow = {
  fromMs: number;
  /** Absent: up to the end of the recording. */
  toMs?: number;
  /** `fromMs` is where the audio starts, after a partial result. */
  exactFrom?: boolean;
};

export type WindowOutcome = {
  /** Audio the server actually sent, or kept from a partial result. */
  lengthSec: number;
  /** Time the diarization call took; absent when there was none. */
  diarizeMs?: number;
  budgetMs?: number;
  /** Nothing came back in time. */
  deferred?: boolean;
  /** Only the beginning came back; the next call starts here. */
  resumeMs?: number;
};

/** Whether a window of this length may be cut again after a slow call. */
export function canSplitWindow(lengthSec: number): boolean {
  return lengthSec >= 2 * MIN_SPLIT_SEC + CHUNK_OVERLAP_SECONDS;
}

function audioSec(w: PartWindow, durationMs: number): number {
  const lead = w.fromMs > 0 && !w.exactFrom ? HALF : 0;
  const trail = w.toMs != null ? HALF : 0;
  return ((w.toMs ?? durationMs) - w.fromMs) / 1000 + lead + trail;
}

/** Fewest even calls that cover `audio` seconds within `limitSec` each. */
function callsFor(audio: number, limitSec: number): number {
  const limit = limitSec * SLACK;
  if (audio <= limit) return 1;
  return Math.max(2, Math.ceil((audio - CHUNK_OVERLAP_SECONDS) / (limit - CHUNK_OVERLAP_SECONDS) - 1e-6));
}

const evenSec = (audio: number, n: number) => (audio + (n - 1) * CHUNK_OVERLAP_SECONDS) / n;

/**
 * Number of even calls that ends soonest. `free` holds, for each lane, the
 * seconds until it can take a call.
 */
export function fastestCount(audio: number, limitSec: number, free: number[], cost: (sec: number) => number): number {
  const fewest = callsFor(audio, limitSec);
  if (free.length < 2) return fewest;
  // Far from the end every lane stays busy whatever the count.
  if (fewest > 4 * free.length) return fewest;
  let best = fewest;
  let soonest = Infinity;
  for (let n = fewest; n <= fewest + free.length; n++) {
    const len = evenSec(audio, n);
    if (n > fewest && len < MIN_EVEN_SEC) break;
    const lanes = [...free];
    const c = cost(len);
    for (let k = 0; k < n; k++) {
      lanes.sort((x, y) => x - y);
      lanes[0]! += c;
    }
    const end = Math.max(...lanes);
    // An extra cut must buy a noticeable gain.
    if (end < soonest * (n === fewest ? 1 : 0.95)) {
      soonest = end;
      best = n;
    }
  }
  return best;
}

function cutAt(w: PartWindow, durationMs: number, k: number, n: number): number {
  return Math.round(w.fromMs + (((w.toMs ?? durationMs) - w.fromMs) * k) / n);
}

function piece(w: PartWindow, durationMs: number, k: number, n: number): PartWindow {
  const out: PartWindow = { fromMs: k === 0 ? w.fromMs : cutAt(w, durationMs, k, n) };
  if (k < n - 1) out.toMs = cutAt(w, durationMs, k + 1, n);
  else if (w.toMs != null) out.toMs = w.toMs;
  if (k === 0 && w.exactFrom) out.exactFrom = true;
  return out;
}

/** How many calls may run at once; pressure from the server lowers it for a while. */
export class Lanes {
  private cap: number;
  private calm = 0;
  private pausedUntil = 0;
  constructor(private readonly max: number, private readonly floor = 1) {
    this.cap = max;
  }
  get limit() {
    return this.cap;
  }
  /** Milliseconds left before a new call may start. */
  wait(now = Date.now()) {
    return Math.max(0, this.pausedUntil - now);
  }
  ease(pauseMs = 0, now = Date.now()) {
    this.calm = 0;
    // Several calls failing together count once.
    if (now >= this.pausedUntil) this.cap = Math.max(this.floor, Math.ceil(this.cap / 2));
    this.pausedUntil = Math.max(this.pausedUntil, now + Math.max(pauseMs, 1_000));
  }
  settled() {
    if (this.cap < this.max && ++this.calm >= 4) {
      this.cap += 1;
      this.calm = 0;
    }
  }
}

/** A call an earlier run of the same import finished. */
export type FinishedWindow<T extends WindowOutcome = WindowOutcome> = { w: PartWindow; r: T };

/**
 * What earlier calls covered and what is left. Of calls that overlap, the
 * one reaching furthest is kept.
 */
export function resumePlan<T extends WindowOutcome>(done: FinishedWindow<T>[], durationMs: number) {
  const endOf = ({ w, r }: FinishedWindow<T>) => (r.resumeMs != null && r.resumeMs > w.fromMs ? r.resumeMs : (w.toMs ?? durationMs));
  const cut = ({ w, r }: FinishedWindow<T>) => r.resumeMs != null && r.resumeMs > w.fromMs;
  const sorted = [...done].sort((a, b) => a.w.fromMs - b.w.fromMs || endOf(b) - endOf(a));
  const kept: FinishedWindow<T>[] = [];
  const gaps: PartWindow[] = [];
  let at = 0;
  let exact = false;
  let covered = 0;
  const gap = (toMs?: number): PartWindow => ({ fromMs: at, ...(toMs != null ? { toMs } : {}), ...(exact ? { exactFrom: true } : {}) });
  for (const d of sorted) {
    const end = endOf(d);
    if (d.w.fromMs < at) continue;
    if (d.w.fromMs > at) gaps.push(gap(d.w.fromMs));
    kept.push(d);
    covered += (end - d.w.fromMs) / 1000;
    at = end;
    exact = cut(d);
    if (!exact && d.w.toMs == null) return { kept, gaps, rest: null, covered };
  }
  return { kept, gaps, rest: at < durationMs ? gap() : null, covered };
}

/**
 * Cover the recording with calls through `send`. The first `seed` answers
 * come one at a time, for when later calls depend on voices found by earlier
 * ones; the rest run `parallel` at once.
 */
export async function runWindows<T extends WindowOutcome>(opts: {
  durationMs: number;
  parallel: number;
  lanes?: Lanes;
  seed: number;
  /** Gap between the starts of two calls. */
  staggerMs?: number;
  pacing?: PartPacing;
  /** Calls finished by an earlier run; only the rest is sent. */
  done?: FinishedWindow<T>[];
  send: (w: PartWindow) => Promise<T>;
  onResult: (w: PartWindow, r: T) => void;
  onSplit?: (w: PartWindow) => void;
  /** Seconds of the recording finished so far, and the time this call took. */
  onCovered?: (coveredSec: number, tookMs: number) => void;
  onFailure?: (err: unknown) => void;
  /** Arrêter: do not start another call. */
  signal?: AbortSignal;
  now?: () => number;
}): Promise<void> {
  const { durationMs } = opts;
  const pacing = opts.pacing ?? new PartPacing();
  const lanes = opts.lanes ?? new Lanes(opts.parallel);
  const now = opts.now ?? Date.now;
  const retry: PartWindow[] = [];
  let cursor: PartWindow | null = { fromMs: 0 };
  let nextCap = Infinity;
  const running = new Map<PartWindow, number>();
  let answered = 0;
  let covered = 0;
  let failure: { err: unknown } | null = null;
  let lastStart = -Infinity;
  if (opts.done?.length) {
    const plan = resumePlan(opts.done, durationMs);
    retry.push(...plan.gaps);
    cursor = plan.rest;
    covered = plan.covered;
    answered = plan.kept.length;
    for (const { r } of plan.kept.slice(-MEMORY)) {
      if (r.diarizeMs && r.diarizeMs > 0) pacing.measured(r.lengthSec, r.diarizeMs, r.budgetMs ? r.budgetMs / 1000 : undefined);
    }
  }

  const carve = (): PartWindow => {
    const rest = cursor!;
    const limit = Math.min(nextCap, pacing.windowSec());
    const capped = nextCap < Infinity;
    nextCap = Infinity;
    const audio = audioSec(rest, durationMs);
    let n = callsFor(audio, limit);
    if (!capped && answered >= opts.seed) {
      const t = now();
      const free = [...running.values()].map((end) => Math.max(0, (end - t) / 1000));
      while (free.length < lanes.limit) free.push(0);
      n = fastestCount(audio, limit, free, (sec) => pacing.costSec(sec));
    }
    const w = piece(rest, durationMs, 0, n);
    cursor = w.toMs != null ? { fromMs: w.toMs } : null;
    return w;
  };

  const take = (): PartWindow | null => {
    retry.sort((a, b) => a.fromMs - b.fromMs);
    const w = retry.shift();
    if (!w) return cursor ? carve() : null;
    const n = callsFor(audioSec(w, durationMs), pacing.windowSec());
    for (let k = 1; k < n; k++) retry.push(piece(w, durationMs, k, n));
    return piece(w, durationMs, 0, n);
  };

  const step = async (w: PartWindow, delay: number) => {
    if (delay > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        opts.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
    if (failure || opts.signal?.aborted) return;
    const t0 = now();
    const r = await opts.send(w);
    const took = (r.diarizeMs ?? 0) / 1000;
    const budget = r.budgetMs ? r.budgetMs / 1000 : undefined;
    if (r.deferred) {
      pacing.cutOff(r.lengthSec, took, budget);
      const cap = Math.max(MIN_SPLIT_SEC + CHUNK_OVERLAP_SECONDS, Math.min(pacing.windowSec(), r.lengthSec * AFTER_CUT_OFF));
      if (w.toMs == null || cursor?.fromMs === w.toMs) {
        cursor = { fromMs: w.fromMs, ...(w.exactFrom ? { exactFrom: true } : {}) };
        nextCap = cap;
      } else {
        const n = Math.max(2, Math.ceil((r.lengthSec - CHUNK_OVERLAP_SECONDS) / (cap - CHUNK_OVERLAP_SECONDS) - 0.25));
        for (let k = 0; k < n; k++) retry.push(piece(w, durationMs, k, n));
      }
      opts.onSplit?.(w);
      return;
    }
    answered += 1;
    lanes.settled();
    opts.onResult(w, r);
    if (took > 0) pacing.measured(r.lengthSec, took, budget);
    if (r.resumeMs != null && r.resumeMs > w.fromMs) {
      covered += (r.resumeMs - w.fromMs) / 1000;
      // Hand the rest back to the cursor when nothing after it has started.
      if (w.toMs == null || cursor?.fromMs === w.toMs) cursor = { fromMs: r.resumeMs, exactFrom: true };
      else retry.push({ fromMs: r.resumeMs, toMs: w.toMs, exactFrom: true });
    } else {
      covered += ((w.toMs ?? durationMs) - w.fromMs) / 1000;
    }
    opts.onCovered?.(covered, now() - t0);
  };

  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pump = () => {
      clearTimeout(timer);
      if (failure) {
        if (!running.size) reject(failure.err);
        return;
      }
      if (opts.signal?.aborted) {
        if (!failure) failure = { err: Object.assign(new Error("Traitement arrêté."), { name: "AbortError" }) };
        if (!running.size) reject(failure.err);
        return;
      }
      const wait = lanes.wait(now());
      if (wait > 0 && (cursor || retry.length)) {
        timer = setTimeout(pump, wait);
        return;
      }
      while (running.size < (answered < opts.seed ? 1 : lanes.limit)) {
        const w = take();
        if (!w) break;
        const t = now();
        const start = Math.max(t, lastStart + (opts.staggerMs ?? 0));
        lastStart = start;
        running.set(w, start + pacing.costSec(audioSec(w, durationMs)) * 1000);
        step(w, start - t)
          .catch((err) => {
            if (!failure) {
              failure = { err };
              opts.onFailure?.(err);
            }
          })
          .finally(() => {
            running.delete(w);
            pump();
          });
      }
      if (!running.size && !failure) resolve();
    };
    pump();
  });
}
