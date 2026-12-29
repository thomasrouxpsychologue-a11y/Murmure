/**
 * Join overlapping transcribed pieces without repeating the shared audio.
 *
 * Two pieces often cut the same speech into different segments, so whole
 * segments cannot be assigned by their midpoint. Each boundary is resolved
 * word by word: the words both pieces heard in the overlap are aligned and
 * the text switches from one piece to the next at a shared word.
 */

import type { RawDiarizedSegment } from "./diarization-types";
import type { Voice } from "./link-speakers";
import type { VoiceWindow } from "./turn-refinement";

export type Piece = { offset: number; length: number; raw: RawDiarizedSegment[]; voices?: Record<string, Voice>; windows?: VoiceWindow[] };

type Seg = { speaker: string; start: number; end: number; confidence?: number; words: string[] };
type Word = { seg: Seg; i: number; key: string; t: number };

function keyOf(w: string): string {
  return w
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function toSegs(p: Piece): Seg[] {
  const out: Seg[] = [];
  for (const s of p.raw) {
    const text = (s.text || "").trim();
    if (!text) continue;
    const start = (s.start ?? 0) + p.offset;
    const end = Math.max(start, (s.end ?? s.start ?? 0) + p.offset);
    out.push({ speaker: s.speaker || "A", start, end, confidence: s.confidence, words: text.split(/\s+/) });
  }
  return out;
}

function wordsOf(segs: Seg[]): Word[] {
  const out: Word[] = [];
  for (const seg of segs) {
    const n = seg.words.length;
    seg.words.forEach((w, i) => {
      out.push({ seg, i, key: keyOf(w), t: seg.start + ((seg.end - seg.start) * (i + 0.5)) / n });
    });
  }
  return out;
}

/** Keep words [from, to) of a flattened word list, trimming segment times to match. */
function sliceWords(words: Word[], from: number, to: number): Seg[] {
  const out: Seg[] = [];
  for (let k = from; k < to; ) {
    const seg = words[k]!.seg;
    const a = words[k]!.i;
    let m = k;
    while (m < to && words[m]!.seg === seg) m++;
    const b = words[m - 1]!.i + 1;
    const n = seg.words.length;
    const span = seg.end - seg.start;
    out.push({
      ...seg,
      start: seg.start + (span * a) / n,
      end: seg.start + (span * b) / n,
      words: seg.words.slice(a, b),
    });
    k = m;
  }
  return out;
}

/** Longest common subsequence of nearby words; returns matched index pairs. */
function align(a: Word[], b: Word[], slack: number): [number, number][] {
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  const same = (i: number, j: number) =>
    a[i]!.key !== "" && a[i]!.key === b[j]!.key && Math.abs(a[i]!.t - b[j]!.t) <= slack;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = same(i, j) ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (same(i, j)) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
}

function joinBoundary(prev: Seg[], next: Seg[], lo: number, hi: number): [Seg[], Seg[]] {
  const cut = (lo + hi) / 2;
  const margin = Math.max(1.5, hi - lo);
  const A = wordsOf(prev);
  const B = wordsOf(next);

  let a0 = A.findIndex((w) => w.t >= lo - margin);
  if (a0 < 0) a0 = A.length;
  let b1 = B.findIndex((w) => w.t > hi + margin);
  if (b1 < 0) b1 = B.length;
  a0 = Math.max(a0, A.length - 80);
  b1 = Math.min(b1, 80);

  const tail = A.slice(a0);
  const head = B.slice(0, b1);
  const pairs = align(tail, head, margin + 1).filter(([i, j]) => {
    const t = (tail[i]!.t + head[j]!.t) / 2;
    return t >= lo - margin / 2 && t <= hi + margin / 2;
  });

  // A single short word is weak evidence unless both pieces place it together.
  const strong =
    pairs.length >= 2 ||
    (pairs.length === 1 &&
      tail[pairs[0]![0]]!.key.length >= 3 &&
      Math.abs(tail[pairs[0]![0]]!.t - head[pairs[0]![1]]!.t) <= 1);
  if (strong) {
    const [i, j] = pairs.reduce((best, p) =>
      Math.abs(tail[p[0]]!.t - cut) < Math.abs(tail[best[0]]!.t - cut) ? p : best,
    );
    // Keep the shared word from the earlier piece and continue with the later one.
    return [sliceWords(A, 0, a0 + i + 1), sliceWords(B, j + 1, B.length)];
  }

  let ai = A.findIndex((w) => w.t >= cut);
  if (ai < 0) ai = A.length;
  let bi = B.findIndex((w) => w.t >= cut);
  if (bi < 0) bi = B.length;
  return [sliceWords(A, 0, ai), sliceWords(B, bi, B.length)];
}

export function stitchPieces(pieces: Piece[]): RawDiarizedSegment[] {
  const sorted = [...pieces].sort((a, b) => a.offset - b.offset);
  const segs = sorted.map(toSegs);
  for (let i = 1; i < sorted.length; i++) {
    const p = sorted[i - 1]!;
    const q = sorted[i]!;
    const lo = q.offset;
    const hi = Math.max(lo, p.offset + p.length);
    const [left, right] = joinBoundary(segs[i - 1]!, segs[i]!, lo, hi);
    segs[i - 1] = left;
    segs[i] = right;
  }
  return segs.flat().map((s) => ({
    speaker: s.speaker,
    text: s.words.join(" "),
    start: s.start,
    end: s.end,
    confidence: s.confidence,
  }));
}
