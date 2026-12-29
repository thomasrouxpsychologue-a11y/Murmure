/**
 * Place each French word in time and give it to the speaker heard then.
 *
 * The words come from gpt-transcribe, which gives no timing. A second
 * transcription of the same audio supplies timed words; the two texts are
 * aligned and the times carried over. Only times are taken from it.
 */

import type { DiarizedSegment } from "./openai";
import { transcriptWords, type SentencePair } from "./french-transcript";

export type TimedWord = { word: string; start: number; end: number };
export type PlacedWord = { w: string; start: number; end: number; anchored: boolean };

/** Sub-words: "c'est" and "est-ce" are split the way timed words are. */
export function subKeys(w: string): string[] {
  return w
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function similarity(a: string, b: string): number {
  if (a === b) return 2 + Math.min(a.length, 6) * 0.25;
  if (a.length < 4 || b.length < 4 || Math.abs(a.length - b.length) > 2) return 0;
  let p = 0;
  while (p < a.length && a[p] === b[p]) p++;
  return p >= Math.max(4, Math.min(a.length, b.length) - 2) ? 1 : 0;
}

/** Monotonic alignment of two token lists; returns matched index pairs. */
export function alignTokens(a: string[], b: string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  const W = m + 1;
  const dp = new Float32Array((n + 1) * W);
  const GAP = 0.5;
  for (let i = 1; i <= n; i++) dp[i * W] = -GAP * i;
  for (let j = 1; j <= m; j++) dp[j] = -GAP * j;
  const move = new Uint8Array((n + 1) * W);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const s = similarity(a[i - 1]!, b[j - 1]!);
      let best = dp[(i - 1) * W + j - 1]! + (s || -0.6);
      let mv = s ? 1 : 2;
      const up = dp[(i - 1) * W + j]! - GAP;
      if (up > best) {
        best = up;
        mv = 3;
      }
      const left = dp[i * W + j - 1]! - GAP;
      if (left > best) {
        best = left;
        mv = 4;
      }
      dp[i * W + j] = best;
      move[i * W + j] = mv;
    }
  }
  const pairs: [number, number][] = [];
  for (let i = n, j = m; i > 0 && j > 0; ) {
    const mv = move[i * W + j];
    if (mv === 1) pairs.push([--i, --j]);
    else if (mv === 2) {
      i--;
      j--;
    } else if (mv === 3) i--;
    else j--;
  }
  return pairs.reverse();
}

/**
 * Time every word of `words`. Returns null when too few words match for the
 * timing to be trusted.
 */
export function timeWords(words: string[], timed: TimedWord[], durationSec: number): PlacedWord[] | null {
  if (!words.length || !timed.length) return null;
  const a: string[] = [];
  const owner: number[] = [];
  words.forEach((w, i) => {
    for (const k of subKeys(w)) {
      a.push(k);
      owner.push(i);
    }
  });
  const b: string[] = [];
  const at: [number, number][] = [];
  for (const t of timed) {
    if (!Number.isFinite(t.start) || !Number.isFinite(t.end)) continue;
    const ks = subKeys(t.word || "");
    const span = Math.max(0, t.end - t.start);
    ks.forEach((k, i) => {
      b.push(k);
      at.push([t.start + (span * i) / ks.length, t.start + (span * (i + 1)) / ks.length]);
    });
  }
  if (!a.length || !b.length || a.length * b.length > 4_000_000) return null;
  const pairs = alignTokens(a, b);
  if (pairs.length < Math.min(a.length, 3) || pairs.length < 0.4 * a.length) return null;

  const out: PlacedWord[] = words.map((w) => ({ w, start: 0, end: 0, anchored: false }));
  for (const [i, j] of pairs) {
    const o = out[owner[i]!]!;
    const [s, e] = at[j]!;
    if (!o.anchored) {
      o.start = s;
      o.anchored = true;
    }
    o.end = Math.max(o.start, e);
  }
  // A lone short match far from its neighbours is more likely noise.
  const idx = out.map((o, i) => (o.anchored ? i : -1)).filter((i) => i >= 0);
  idx.forEach((i, k) => {
    const near = (j?: number) => j != null && Math.abs(j - i) <= 3;
    if (out.length > 6 && !near(idx[k - 1]) && !near(idx[k + 1]) && subKeys(out[i]!.w).join("").length < 5) out[i]!.anchored = false;
  });

  // Words without a match share the time left between their neighbours.
  for (let i = 0; i < out.length; ) {
    if (out[i]!.anchored) {
      i++;
      continue;
    }
    let j = i;
    while (j < out.length && !out[j]!.anchored) j++;
    const n = j - i;
    const natural = n * 0.3;
    let lo = i > 0 ? out[i - 1]!.end : Math.max(0, (out[j]?.start ?? durationSec) - natural);
    let hi = j < out.length ? out[j]!.start : Math.min(Math.max(durationSec, lo), lo + natural);
    if (hi < lo) hi = lo;
    if (hi - lo < n * 0.08) {
      // No room between the neighbours: borrow a little from them.
      const mid = (lo + hi) / 2;
      lo = Math.max(0, mid - n * 0.04);
      hi = lo + n * 0.08;
    }
    for (let k = 0; k < n; k++) {
      out[i + k]!.start = lo + ((hi - lo) * k) / n;
      out[i + k]!.end = lo + ((hi - lo) * (k + 1)) / n;
    }
    i = j;
  }
  return out;
}

/** Carry times from the source sentences onto their French versions. */
export function carryTimes(placed: PlacedWord[], pairs: SentencePair[]): PlacedWord[] {
  const out: PlacedWord[] = [];
  let from = 0;
  for (const p of pairs) {
    const src = placed.slice(from, from + transcriptWords(p.source).length);
    from += src.length;
    const dst = transcriptWords(p.french);
    if (!src.length) continue;
    if (src.length === dst.length) {
      dst.forEach((w, i) => out.push({ ...src[i]!, w }));
      continue;
    }
    dst.forEach((w, i) => {
      const x = src[Math.min(src.length - 1, Math.floor((i / dst.length) * src.length))]!;
      const y = src[Math.min(src.length - 1, Math.max(0, Math.ceil(((i + 1) / dst.length) * src.length) - 1))]!;
      out.push({ w, start: x.start, end: Math.max(x.start, y.end), anchored: x.anchored });
    });
  }
  return out;
}

type Span = { speaker: string; start: number; end: number; seg: DiarizedSegment };

function spansOf(segments: DiarizedSegment[]): Span[] {
  return segments
    .filter((s) => s.start != null && s.end != null)
    .map((seg) => ({ speaker: seg.speaker, start: seg.start!, end: Math.max(seg.start!, seg.end!), seg }))
    .sort((x, y) => x.start - y.start);
}

/**
 * For each word, the index of the segment that covers it. Words are kept in
 * order, so the chosen segments never go backwards.
 */
export function assignWords(words: PlacedWord[], segments: DiarizedSegment[]): { segments: DiarizedSegment[]; owner: number[] } | null {
  const spans = spansOf(segments);
  if (!spans.length || !words.length) return null;
  const n = words.length;
  const m = spans.length;
  const cost = (w: PlacedWord, s: Span) => {
    const mid = (w.start + w.end) / 2;
    const d = mid < s.start ? s.start - mid : mid > s.end ? mid - s.end : 0;
    // Very brief segments are weak evidence.
    const brief = s.end - s.start < 0.25 ? 0.3 : 0;
    return Math.min(d, 3) + brief;
  };
  let prev = new Float64Array(m);
  const back: Int32Array[] = [];
  for (let i = 0; i < n; i++) {
    const cur = new Float64Array(m);
    const bk = new Int32Array(m);
    let best = 0;
    for (let j = 0; j < m; j++) {
      if (prev[j]! < prev[best]!) best = j;
      cur[j] = prev[best]! + cost(words[i]!, spans[j]!);
      bk[j] = best;
    }
    back.push(bk);
    prev = cur;
  }
  let j = 0;
  for (let k = 1; k < m; k++) if (prev[k]! < prev[j]!) j = k;
  const owner = new Array<number>(n);
  for (let i = n - 1; i >= 0; i--) {
    owner[i] = j;
    j = back[i]![j]!;
  }
  return { segments: spans.map((s) => s.seg), owner };
}

const round = (t: number) => Math.round(t * 100) / 100;

/**
 * Same result shape as `withFrenchText`, with each word placed by its measured
 * time. Null when the timing is missing or unusable.
 */
export function withTimedText(segments: DiarizedSegment[], pairs: SentencePair[], timed: TimedWord[], durationSec: number): DiarizedSegment[] | null {
  if (!timed.length || segments.some((s) => s.start == null || s.end == null)) return null;
  const source = pairs.flatMap((p) => transcriptWords(p.source));
  const placed = timeWords(source, timed, durationSec);
  if (!placed) return null;
  return groupWords(carryTimes(placed, pairs), segments);
}

function groupWords(words: PlacedWord[], segments: DiarizedSegment[]): DiarizedSegment[] | null {
  const assigned = assignWords(words, segments);
  if (!assigned) return null;
  const out: DiarizedSegment[] = [];
  for (let i = 0; i < words.length; ) {
    let j = i;
    while (j < words.length && assigned.owner[j] === assigned.owner[i]) j++;
    const run = words.slice(i, j);
    out.push({
      ...assigned.segments[assigned.owner[i]!]!,
      text: run.map((w) => w.w).join(" "),
      wordTimes: run.flatMap((w) => [round(w.start), round(w.end)]),
    });
    i = j;
  }
  return out;
}

/**
 * The part of a transcript spoken before `untilSec`, placed by measured time.
 * Null when the timing is missing or unusable, since the cut would be a guess.
 */
export function timedTextUntil(
  segments: DiarizedSegment[],
  pairs: SentencePair[],
  timed: TimedWord[],
  durationSec: number,
  untilSec: number,
): DiarizedSegment[] | null {
  if (!timed.length || segments.some((s) => s.start == null || s.end == null)) return null;
  const placed = timeWords(pairs.flatMap((p) => transcriptWords(p.source)), timed, durationSec);
  if (!placed) return null;
  const all = carryTimes(placed, pairs);
  const after = all.findIndex((w) => (w.start + w.end) / 2 >= untilSec);
  const words = after < 0 ? all : all.slice(0, after);
  if (!words.length) return null;
  return groupWords(words, segments);
}
