/**
 * Choose how much audio one diarization call gets from the speed OpenAI has
 * shown so far in this import, and drive the calls over the whole recording.
 */

import { CHUNK_OVERLAP_SECONDS, REQUEST_BUDGET_MS, SEGMENT_SECONDS } from "./audio-limits";

/** Time of one call that does not depend on the audio length. */
const FIXED_SEC = 1.5;
/** Share of the available time a planned call is expected to use. */
const TARGET_SHARE = 0.8;
/** A call may run this much over the target to save one split. */
const SLACK = 1.05;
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
    if (!rate) return SEGMENT_SECONDS;
    const sec = (this.budget * TARGET_SHARE - FIXED_SEC) / rate;
    return Math.min(SEGMENT_SECONDS, Math.max(MIN_WINDOW_SEC, sec));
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
  const limit = Math.min(SEGMENT_SECONDS + 0.01, limitSec * SLACK);
  if (audio <= limit) return 1;
  return Math.max(2, Math.ceil((audio - CHUNK_OVERLAP_SECONDS) / (limit - CHUNK_OVERLAP_SECONDS) - 1e-6));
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

/**
 * Cover the recording with calls through `send`. The first `seed` answers
 * come one at a time so that later calls share the same voices; the rest run
 * `parallel` at once. `plannedCutsMs` are the cuts chosen at preparation,
 * kept whenever full-length calls fit.
 */
export async function runWindows<T extends WindowOutcome>(opts: {
  durationMs: number;
  plannedCutsMs: number[];
  parallel: number;
  seed: number;
  pacing?: PartPacing;
  send: (w: PartWindow) => Promise<T>;
  onResult: (w: PartWindow, r: T) => void;
  onSplit?: (w: PartWindow) => void;
  /** Seconds of the recording finished so far, and the time this call took. */
  onCovered?: (coveredSec: number, tookMs: number) => void;
  onFailure?: (err: unknown) => void;
  now?: () => number;
}): Promise<void> {
  const { durationMs, plannedCutsMs } = opts;
  const pacing = opts.pacing ?? new PartPacing();
  const now = opts.now ?? Date.now;
  const retry: PartWindow[] = [];
  let cursor: PartWindow | null = { fromMs: 0 };
  let nextCap = Infinity;
  let running = 0;
  let answered = 0;
  let covered = 0;
  let failure: { err: unknown } | null = null;

  const carve = (): PartWindow => {
    const rest = cursor!;
    const limit = Math.min(nextCap, pacing.windowSec());
    nextCap = Infinity;
    const n = callsFor(audioSec(rest, durationMs), limit);
    let w = piece(rest, durationMs, 0, n);
    if (!rest.exactFrom && (rest.fromMs === 0 || plannedCutsMs.includes(rest.fromMs))) {
      const ahead = plannedCutsMs.filter((c) => c > rest.fromMs);
      const planned: PartWindow = ahead.length ? { fromMs: rest.fromMs, toMs: ahead[0] } : { fromMs: rest.fromMs };
      if (ahead.length + 1 === n && callsFor(audioSec(planned, durationMs), limit) === 1) w = planned;
    }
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

  const step = async (w: PartWindow) => {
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
    const pump = () => {
      if (failure) {
        if (!running) reject(failure.err);
        return;
      }
      while (running < (answered < opts.seed ? 1 : opts.parallel)) {
        const w = take();
        if (!w) break;
        running += 1;
        step(w)
          .catch((err) => {
            if (!failure) {
              failure = { err };
              opts.onFailure?.(err);
            }
          })
          .finally(() => {
            running -= 1;
            pump();
          });
      }
      if (!running && !failure) resolve();
    };
    pump();
  });
}
