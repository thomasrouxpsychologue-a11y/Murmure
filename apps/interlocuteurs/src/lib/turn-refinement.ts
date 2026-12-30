/**
 * Refinement passes over a whole conversation, run once speakers are linked.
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
type Win = { vec: Float64Array; words: number[] };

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

/** Pass 1: re-decide each word's speaker from the labels and the voice prints. */
function checkVoices(words: Word[], wins: Win[], seeds: number[][][]): number[] {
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

  for (let round = 0; round < ROUNDS; round++) {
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
      return (same ? PRIOR : 0) + (seen[i] ? (VOICE_WEIGHT * evidence[i]![k]!) / seen[i]! : 0);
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

/** Apply both passes to a conversation given one word per entry, in spoken order. */
export function refineTurns(
  input: (RawDiarizedSegment & { seg?: number })[],
  windows: VoiceWindow[],
  prints: Record<string, number[][]>,
): RawDiarizedSegment[] {
  const ids: string[] = [];
  const words: Word[] = input.map((s, i) => {
    let spk = ids.indexOf(s.speaker);
    if (spk < 0) spk = ids.push(s.speaker) - 1;
    const start = s.start ?? 0;
    return { w: s.text, start, end: Math.max(start, s.end ?? start), spk, seg: s.seg ?? i };
  });

  let lab = words.map((w) => w.spk);
  if (ids.length > 1) {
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
      if (vec.length && (!wins.length || vec.length === wins[0]!.vec.length)) wins.push({ vec, words: inside });
    }
    if (wins.length) lab = checkVoices(words, wins, ids.map((id) => prints[id] ?? []));
    lab = reviewBoundaries(words, lab);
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
  return refineTurns(stitched, windows, prints);
}
