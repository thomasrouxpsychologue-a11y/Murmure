/**
 * Refinement passes over a whole conversation, run once speakers are linked.
 *
 * With a requested count and fewer voices found, a voice that holds two
 * clearly different ones is split first.
 *
 * 1. Voice check: each speaker gets one voice print for the conversation, and
 *    every word is compared with it through short windows of audio. A word
 *    changes speaker when the voice clearly disagrees with the label.
 * 2. Final review: a speaker change that falls inside a sentence, a few words
 *    away from its end, is moved onto that sentence end.
 *
 * Both passes only change who said a word. The words and their order stay.
 */

import type { RawDiarizedSegment } from "./diarization-types";
import { transcriptWords } from "./french-transcript";
import { linkSpeakers } from "./link-speakers";
import { stitchPieces, type Piece } from "./stitch";

/** Voice print of a short window: start, duration and packed embedding. */
export type VoiceWindow = { t: number; d: number; v: string };

const PRIOR = 1;
const VOICE_WEIGHT = 8;
const VOICE_CAP = 0.4;
const SWITCH_INSIDE = 3;
const SWITCH_COMMA = 2.2;
const SWITCH_END = 1;
const PAUSE_SEC = 0.6;
const PAUSE_DISCOUNT = 1;
const ROUNDS = 2;
/** A standalone turn this short is an interjection: windows around it mostly hear others. */
const INTERJECTION_WORDS = 4;
const INTERJECTION_PRIOR = 3;
/** Furthest a boundary moves in the final review, in words. */
const REVIEW_REACH = 3;
const SCALE = 400;

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

function unit(v: Float64Array): Float64Array {
  const n = Math.sqrt(dot(v, v)) || 1;
  return v.map((x) => x / n);
}

/** Pack an embedding as base64 int8. */
export function packVoice(vec: number[]): string {
  const norm = Math.sqrt(dot(vec, vec));
  if (!norm || !Number.isFinite(norm)) return "";
  let bin = "";
  for (const x of vec) bin += String.fromCharCode(Math.max(-127, Math.min(127, Math.round((x / norm) * SCALE))) & 255);
  return btoa(bin);
}

export function unpackVoice(v: string): Float64Array {
  const bin = atob(v);
  return unit(Float64Array.from(bin, (c) => ((c.charCodeAt(0) << 24) >> 24) / SCALE));
}

type Word = { w: string; start: number; end: number; spk: number; seg: number };
type Win = { vec: Float64Array; words: number[]; t: number; speech: number };

const endsSentence = (w: string) => /[.?!…]["»”)]?$/.test(w);
const endsClause = (w: string) => /[,;:]$/.test(w);
const closes = (w: string) => endsSentence(w) || endsClause(w);

function interjections(words: Word[]): boolean[] {
  const out = words.map(() => false);
  for (let i = 0; i < words.length; ) {
    let j = i + 1;
    while (j < words.length && words[j]!.spk === words[i]!.spk) j++;
    if (j - i <= INTERJECTION_WORDS && (i === 0 || closes(words[i - 1]!.w)) && closes(words[j - 1]!.w)) out.fill(true, i, j);
    i = j;
  }
  return out;
}

function switchCost(a: Word, b: Word): number {
  let c = endsSentence(a.w) ? SWITCH_END : endsClause(a.w) ? SWITCH_COMMA : SWITCH_INSIDE;
  if (b.start - a.end > PAUSE_SEC) c -= PAUSE_DISCOUNT;
  return Math.max(0.2, c);
}

/**
 * Pass 1: re-decide each word's speaker from the labels and the voice prints.
 * `from` lists, for the last seeds, the voice each was split off from.
 */
function checkVoices(words: Word[], wins: Win[], seeds: number[][][], from: number[] = []): number[] {
  const n = words.length;
  const K = seeds.length;
  const dim = wins[0]!.vec.length;
  const cost = words.map((w, i) => (i ? switchCost(words[i - 1]!, w) : 0));
  const argmax = (v: Float64Array) => {
    let b = 0;
    for (let k = 1; k < K; k++) if (v[k]! > v[b]!) b = k;
    return b;
  };
  const kept = interjections(words);
  let lab = words.map((w) => w.spk);

  const first = K - from.length;
  for (let round = 0; round < (from.length ? SPLIT_ROUNDS : ROUNDS); round++) {
    const sums = seeds.map((list) => {
      const c = new Float64Array(dim);
      for (const s of list) if (s.length === dim) for (let d = 0; d < dim; d++) c[d]! += s[d]!;
      return c;
    });
    for (const win of wins) {
      if (win.words.length < 2) continue;
      const count = new Float64Array(K);
      for (const i of win.words) count[lab[i]!]!++;
      const k = argmax(count);
      if (count[k]! / win.words.length < 0.8) continue;
      const c = sums[k]!;
      for (let d = 0; d < dim; d++) c[d]! += win.vec[d]!;
    }
    const known = sums.map((_, k) => k).filter((k) => dot(sums[k]!, sums[k]!) > 0);
    if (known.length < 2) return lab;
    const prints = sums.map(unit);

    const evidence = words.map(() => new Float64Array(K));
    const seen = new Float64Array(n);
    for (const win of wins) {
      const sim = known.map((k) => dot(prints[k]!, win.vec));
      const top = Math.max(...sim);
      const mean = sim.reduce((a, b) => a + b, 0) / sim.length;
      // A speaker without a voice print is neither favoured nor ruled out.
      const delta = new Float64Array(K).fill(Math.max(-VOICE_CAP, mean - top));
      known.forEach((k, q) => (delta[k] = Math.max(-VOICE_CAP, sim[q]! - top)));
      for (const i of win.words) {
        seen[i]!++;
        for (let k = 0; k < K; k++) evidence[i]![k]! += delta[k]!;
      }
    }
    const emit = (i: number, k: number) => {
      const same = k === words[i]!.spk;
      if (kept[i]) return same ? INTERJECTION_PRIOR : 0;
      const prior = same ? PRIOR : k >= first && from[k - first] === words[i]!.spk ? SPLIT_PRIOR : 0;
      return prior + (seen[i] ? (VOICE_WEIGHT * evidence[i]![k]!) / seen[i]! : 0);
    };

    let prev = Float64Array.from({ length: K }, (_, k) => emit(0, k));
    const back = new Int32Array(n * K);
    for (let i = 1; i < n; i++) {
      const b = argmax(prev);
      const cur = new Float64Array(K);
      for (let k = 0; k < K; k++) {
        const moved = prev[b]! - cost[i]! > prev[k]!;
        cur[k] = (moved ? prev[b]! - cost[i]! : prev[k]!) + emit(i, k);
        back[i * K + k] = moved ? b : k;
      }
      prev = cur;
    }
    let k = argmax(prev);
    lab = new Array<number>(n);
    for (let i = n - 1; i >= 0; i--) {
      lab[i] = k;
      k = back[i * K + k]!;
    }
  }
  return lab;
}

/** A voice split off needs this many well-spoken windows on each side. */
const SPLIT_MIN_WINDOWS = 4;
/** Windows with less speech than this say too little to found a voice. */
const SPLIT_MIN_SPEECH_SEC = 1;
const SPLIT_MIN_WORDS = 3;
/** Above this similarity the two halves, or a half and a known voice, are one voice. */
const SPLIT_MAX_SIM = 0.5;
/** Trust given to a voice split off from a label; below PRIOR, so the voice must carry it. */
const SPLIT_PRIOR = 0.5;
const SPLIT_ROUNDS = 3;
/** Long recordings are split on an even sample of their windows. */
const SPLIT_MAX_WINDOWS = 150;

function centre(vs: ArrayLike<number>[]): Float64Array {
  const c = new Float64Array(vs[0]!.length);
  for (const v of vs) for (let d = 0; d < c.length; d++) c[d]! += v[d]!;
  return unit(c);
}

type Halves = { big: Float64Array; small: Float64Array; sim: number; weight: number };

/** The clearest way to cut a set of windows into two voices, or null. */
function halves(vs: Float64Array[]): Halves | null {
  const n = vs.length;
  const S = vs.map((a) => Float64Array.from(vs, (b) => dot(a, b)));
  const mean = (X: number[], Y: number[]) => {
    let s = 0;
    let m = 0;
    for (const i of X) {
      for (const j of Y) {
        if (i === j) continue;
        s += S[i]![j]!;
        m++;
      }
    }
    return m ? s / m : 0;
  };
  const settle = (start: number[]): Halves | null => {
    let side = start;
    let A: number[] = [];
    let B: number[] = [];
    let ca = vs[0]!;
    let cb = vs[0]!;
    const group = () => {
      A = [];
      B = [];
      side.forEach((l, i) => (l ? B : A).push(i));
      if (!A.length || !B.length) return false;
      ca = centre(A.map((i) => vs[i]!));
      cb = centre(B.map((i) => vs[i]!));
      return true;
    };
    for (let r = 0; r < 12; r++) {
      if (!group()) return null;
      const next = vs.map((v) => (dot(v, cb) > dot(v, ca) ? 1 : 0));
      const same = next.every((l, i) => l === side[i]);
      side = next;
      if (same) break;
    }
    if (!group()) return null;
    if (B.length > A.length) [A, B, ca, cb] = [B, A, cb, ca];
    if (B.length < SPLIT_MIN_WINDOWS) return null;
    const gap = Math.min(mean(A, A), mean(B, B)) - mean(A, B);
    // A clear cut that explains many windows beats a few odd ones.
    return { big: ca, small: cb, sim: dot(ca, cb), weight: gap * B.length };
  };

  // Starting cuts come from average-linkage clustering.
  const clusters = vs.map((_, i) => [i]);
  const M = S.map((r) => Float64Array.from(r));
  const alive = new Set(clusters.map((_, i) => i));
  const starts = new Map<string, number[]>();
  while (alive.size > 1) {
    let top = -Infinity;
    let a = -1;
    let b = -1;
    const list = [...alive];
    for (let x = 0; x < list.length; x++) {
      for (let y = 0; y < x; y++) {
        const s = M[list[x]!]![list[y]!]!;
        if (s > top) [top, a, b] = [s, list[y]!, list[x]!];
      }
    }
    const na = clusters[a]!.length;
    const nb = clusters[b]!.length;
    for (const k of alive) if (k !== a && k !== b) M[a]![k] = M[k]![a] = (M[a]![k]! * na + M[b]![k]! * nb) / (na + nb);
    clusters[a] = clusters[a]!.concat(clusters[b]!);
    alive.delete(b);
    if (alive.size > 6) continue;
    for (const k of alive) {
      const c = clusters[k]!;
      if (c.length < SPLIT_MIN_WINDOWS || n - c.length < SPLIT_MIN_WINDOWS) continue;
      const side = new Array<number>(n).fill(0);
      for (const i of c) side[i] = 1;
      starts.set(side.join(""), side);
    }
  }
  const all = centre(vs);
  let far = 0;
  vs.forEach((v, i) => {
    if (dot(v, all) < dot(vs[far]!, all)) far = i;
  });
  let other = 0;
  for (let i = 0; i < n; i++) if (S[far]![i]! < S[far]![other]!) other = i;
  starts.set("far", vs.map((_, i) => (S[i]![other]! > S[i]![far]! ? 1 : 0)));

  let best: Halves | null = null;
  for (const side of starts.values()) {
    const h = settle(side);
    if (h && (!best || h.weight > best.weight)) best = h;
  }
  return best;
}

/**
 * Fewer voices than the requested count: look inside each voice for a second
 * one that the engine merged with it. Adds the new voices to `ids` and `seeds`
 * and returns, for each, the voice it came from.
 */
function splitVoices(words: Word[], wins: Win[], ids: string[], seeds: number[][][], target: number): number[] {
  const K = ids.length;
  const pools: Win[][] = ids.map(() => []);
  for (const w of [...wins].sort((a, b) => a.t - b.t)) {
    if (w.words.length < SPLIT_MIN_WORDS || w.speech < SPLIT_MIN_SPEECH_SEC) continue;
    const count = new Map<number, number>();
    for (const i of w.words) count.set(words[i]!.spk, (count.get(words[i]!.spk) ?? 0) + 1);
    const [k, m] = [...count].sort((x, y) => y[1] - x[1])[0]!;
    if (m / w.words.length < 0.9) continue;
    const pool = pools[k]!;
    // Neighbouring parts hear the same audio in their overlap.
    if (pool.length && w.t - pool[pool.length - 1]!.t < 0.8) continue;
    pool.push(w);
  }
  const mid = (p: Win[]) => centre(p.map((w) => w.vec));
  const from: number[] = [];
  while (ids.length < target) {
    let best: (Halves & { k: number }) | null = null;
    for (let k = 0; k < pools.length; k++) {
      const pool = pools[k]!;
      if (pool.length < 2 * SPLIT_MIN_WINDOWS) continue;
      const step = Math.max(1, pool.length / SPLIT_MAX_WINDOWS);
      const sample = Array.from({ length: Math.min(pool.length, SPLIT_MAX_WINDOWS) }, (_, i) => pool[Math.floor(i * step)]!.vec);
      const h = halves(sample);
      if (!h || h.sim > SPLIT_MAX_SIM || (best && h.weight <= best.weight)) continue;
      // Speech of a voice already known is left to the voice check.
      if (pools.some((q, j) => j !== k && q.length >= 2 && dot(mid(q), h.small) > SPLIT_MAX_SIM)) continue;
      best = { ...h, k };
    }
    if (!best) break;
    const { k, big, small } = best;
    const nk = ids.length;
    let id = `S${nk + 1}`;
    for (let i = nk + 2; ids.includes(id); i++) id = `S${i}`;
    ids.push(id);
    from.push(k < K ? k : from[k - K]!);
    seeds[k] = [Array.from(big)];
    seeds[nk] = [Array.from(small)];
    const moved = (w: Win) => dot(w.vec, small) > dot(w.vec, big);
    pools[nk] = pools[k]!.filter(moved);
    pools[k] = pools[k]!.filter((w) => !moved(w));
  }
  return from;
}

/**
 * Pass 2: move a speaker change that cuts a sentence onto the nearest sentence
 * end. Each side keeps at least two words, so short interjections stay put.
 */
function reviewBoundaries(words: Word[], input: number[]): number[] {
  const lab = [...input];
  const starts = [0];
  for (let i = 1; i < input.length; i++) if (input[i] !== input[i - 1]) starts.push(i);
  starts.push(input.length);
  for (let r = 1; r < starts.length - 1; r++) {
    const a0 = starts[r - 1]!;
    const x = starts[r]!;
    const b1 = starts[r + 1]!;
    const before = words[x - 1]!.w;
    if (endsSentence(before) || endsClause(before)) continue;
    let to = -1;
    for (let d = 1; d <= REVIEW_REACH && to < 0; d++) {
      for (const y of [x - d, x + d]) {
        if (y > a0 + 1 && y < b1 - 1 && endsSentence(words[y - 1]!.w)) {
          to = y;
          break;
        }
      }
    }
    if (to < 0) continue;
    for (let i = to; i < x; i++) lab[i] = input[x]!;
    for (let i = x; i < to; i++) lab[i] = input[x - 1]!;
  }
  return lab;
}

type Origin = { speaker: string; seg: number; confidence?: number };

/** Apply both passes to a conversation given one word per entry, in spoken order. `target` is the requested count. */
export function refineTurns(
  input: (RawDiarizedSegment & { seg?: number })[],
  windows: VoiceWindow[],
  prints: Record<string, number[][]>,
  target = 0,
): RawDiarizedSegment[] {
  const ids: string[] = [];
  const words: Word[] = input.map((s, i) => {
    let spk = ids.indexOf(s.speaker);
    if (spk < 0) spk = ids.push(s.speaker) - 1;
    const start = s.start ?? 0;
    return { w: s.text, start, end: Math.max(start, s.end ?? start), spk, seg: s.seg ?? i };
  });

  let lab = words.map((w) => w.spk);
  if (ids.length > 1 || target > 1) {
    // Words bucketed by second keep long recordings cheap.
    const buckets = new Map<number, number[]>();
    words.forEach((w, i) => {
      const b = Math.floor((w.start + w.end) / 2);
      const l = buckets.get(b);
      if (l) l.push(i);
      else buckets.set(b, [i]);
    });
    const wins: Win[] = [];
    for (const win of windows) {
      const inside: number[] = [];
      for (let b = Math.floor(win.t); b <= Math.floor(win.t + win.d); b++) {
        for (const i of buckets.get(b) ?? []) {
          const mid = (words[i]!.start + words[i]!.end) / 2;
          if (mid >= win.t && mid < win.t + win.d) inside.push(i);
        }
      }
      if (!inside.length) continue;
      const vec = unpackVoice(win.v);
      if (!vec.length || (wins.length && vec.length !== wins[0]!.vec.length)) continue;
      let speech = 0;
      if (target > ids.length) {
        for (const i of inside) speech += Math.max(0, Math.min(win.t + win.d, words[i]!.end) - Math.max(win.t, words[i]!.start));
      }
      wins.push({ vec, words: inside, t: win.t, speech });
    }
    if (wins.length) {
      const seeds = ids.map((id) => prints[id] ?? []);
      const from = target > ids.length ? splitVoices(words, wins, ids, seeds, target) : [];
      if (ids.length > 1) lab = checkVoices(words, wins, seeds, from);
    }
    if (ids.length > 1) lab = reviewBoundaries(words, lab);
  }

  const out: RawDiarizedSegment[] = [];
  for (let i = 0; i < words.length; ) {
    let j = i + 1;
    while (j < words.length && lab[j] === lab[i] && words[j]!.seg === words[i]!.seg) j++;
    const run = words.slice(i, j);
    // Results are ordered by start time later on; keep spoken order intact.
    const prev = out[out.length - 1];
    const start = prev ? Math.max(run[0]!.start, prev.start! + 0.001) : run[0]!.start;
    out.push({
      speaker: ids[lab[i]!]!,
      text: run.map((w) => w.w).join(" "),
      start,
      end: run.reduce((m, w) => Math.max(m, w.end), start + 0.05),
      confidence: input[i]!.confidence,
    });
    i = j;
  }
  return out;
}

function timesOf(s: RawDiarizedSegment): { words: string[]; times: number[] } | null {
  if (!s.wordTimes?.length) return null;
  const words = transcriptWords(s.text || "");
  return words.length && s.wordTimes.length === words.length * 2 ? { words, times: s.wordTimes } : null;
}

/**
 * A busy server may leave some voices without a print. The short windows it
 * did compute over such a voice stand in for it.
 */
function fillVoices(p: Piece): Piece {
  if (!p.windows?.length) return p;
  const voices = { ...p.voices };
  const cover = (w: VoiceWindow, label: string, own: boolean) =>
    p.raw.reduce((n, s) => {
      if (((s.speaker || "A") === label) !== own || s.start == null || s.end == null) return n;
      return n + Math.max(0, Math.min(s.end, w.t + w.d) - Math.max(s.start, w.t));
    }, 0);
  let filled = false;
  for (const label of new Set(p.raw.map((s) => s.speaker || "A"))) {
    if (voices[label]?.vec?.length) continue;
    let sum: Float64Array | null = null;
    for (const w of p.windows) {
      if (cover(w, label, true) < w.d * 0.6 || cover(w, label, false) > w.d * 0.2) continue;
      const v = unpackVoice(w.v);
      if (!v.length || (sum && sum.length !== v.length)) continue;
      sum ??= new Float64Array(v.length);
      for (let i = 0; i < v.length; i++) sum[i]! += v[i]!;
    }
    if (sum) {
      voices[label] = { vec: Array.from(unit(sum)) };
      filled = true;
    }
  }
  return filled ? { ...p, voices } : p;
}

/** Link speakers across parts, join the parts and refine who said each word. */
export function assemblePieces(input: Piece[], speakerCount?: number): RawDiarizedSegment[] {
  const sorted = [...input].sort((a, b) => a.offset - b.offset);
  // Only a requested count says how many voices to keep apart.
  const pieces = speakerCount && speakerCount > 1 ? sorted.map(fillVoices) : sorted;
  const linked = linkSpeakers(pieces, speakerCount);
  if (!pieces.some((p) => p.raw.some((s) => timesOf(s)))) return stitchPieces(linked);

  const prints: Record<string, number[][]> = {};
  const windows: VoiceWindow[] = [];
  pieces.forEach((p, i) => {
    const named = new Map(p.raw.map((s, j) => [s.speaker, linked[i]!.raw[j]!.speaker]));
    for (const [label, voice] of Object.entries(p.voices ?? {})) {
      const to = named.get(label);
      if (to && voice?.vec?.length) (prints[to] ??= []).push(voice.vec);
    }
    for (const w of p.windows ?? []) windows.push({ ...w, t: w.t + p.offset });
  });

  // Stitch one word at a time so measured times survive the joins.
  // Stitching ignores speakers, so each word carries its origin in that field.
  const origin: Origin[] = [];
  const exploded = linked.map((p) => ({
    ...p,
    raw: p.raw.flatMap((s) => {
      const timed = timesOf(s);
      const words = timed?.words ?? transcriptWords(s.text || "");
      const a = s.start ?? 0;
      const span = Math.max(0, (s.end ?? a) - a);
      const tag = String(origin.push({ speaker: s.speaker || "A", seg: origin.length, confidence: s.confidence }) - 1);
      return words.map((text, i) => ({
        speaker: tag,
        text,
        start: timed ? timed.times[2 * i]! : a + (span * i) / words.length,
        end: timed ? timed.times[2 * i + 1]! : a + (span * (i + 1)) / words.length,
      }));
    }),
  }));
  const stitched: (RawDiarizedSegment & { seg: number })[] = [];
  for (const s of stitchPieces(exploded)) {
    const o = origin[Number(s.speaker)]!;
    const last = stitched[stitched.length - 1];
    // Detached punctuation cut off at a join goes back to its word.
    if (last && last.seg === o.seg && !/[\p{L}\p{N}]/u.test(s.text)) last.text = `${last.text} ${s.text}`;
    else stitched.push({ ...s, ...o });
  }
  return refineTurns(stitched, windows, prints, speakerCount ?? 0);
}
