/**
 * Assembly of recordings of many hours.
 *
 * Linking every voice of every part at once grows with the cube of their
 * number. Long recordings are assembled in stretches of about half an hour,
 * and the voices found in each stretch are then linked to one another.
 */

import { MAX_AUDIO_TOLERANCE_SECONDS, SESSION_AUDIO_SECONDS } from "./audio-limits";
import type { RawDiarizedSegment } from "./diarization-types";
import { linkSpeakers } from "./link-speakers";
import type { Piece } from "./stitch";
import { assemblePieces as assembleAll, unpackVoice } from "./turn-refinement";

const STRETCH_SEC = 30 * 60;
const STRETCH_VOICES = 160;
/** Sub-prints that stand for one voice of one stretch. */
const SHARES = 4;

const isRef = (label: string) => /^S\d+$/.test(label);
const mid = (s: RawDiarizedSegment) => ((s.start ?? 0) + (s.end ?? s.start ?? 0)) / 2;

type Stretch = { pieces: Piece[]; from: number; to: number };
type Found = { stretch: number; label: string; sec: number; prints: ArrayLike<number>[]; refs: Map<string, number>; edges: RawDiarizedSegment[] };

function stretches(pieces: Piece[]): Stretch[] {
  const end = pieces.reduce((m, p) => Math.max(m, p.offset + p.length), 0);
  let voices = 0;
  for (const p of pieces) voices += new Set(p.raw.map((s) => s.speaker)).size;
  const count = Math.max(2, Math.ceil(end / STRETCH_SEC), Math.ceil(voices / STRETCH_VOICES));
  const each = Math.ceil(voices / count);
  const cuts = [0];
  let seen = 0;
  pieces.forEach((p, i) => {
    seen += new Set(p.raw.map((s) => s.speaker)).size;
    const last = pieces[cuts[cuts.length - 1]!]!;
    if (i > cuts[cuts.length - 1]! && i < pieces.length - 1 && (seen >= each || p.offset - last.offset >= STRETCH_SEC)) {
      cuts.push(i);
      seen = 0;
    }
  });
  // Neighbouring stretches share one part, and the text passes from one to the next in its middle.
  const at = (i: number) => pieces[i]!.offset + pieces[i]!.length / 2;
  return cuts.map((c, k) => {
    const next = cuts[k + 1];
    return {
      pieces: pieces.slice(c, next == null ? pieces.length : next + 1),
      from: k ? at(c) : -Infinity,
      to: next == null ? Infinity : at(next),
    };
  });
}

function mean(prints: ArrayLike<number>[]): number[] {
  const dim = prints[0]!.length;
  const sum = new Array<number>(dim).fill(0);
  for (const v of prints) if (v.length === dim) for (let i = 0; i < dim; i++) sum[i]! += v[i]!;
  const n = Math.sqrt(sum.reduce((a, x) => a + x * x, 0)) || 1;
  return sum.map((x) => x / n);
}

/** Who speaks at a given moment of an assembled stretch. */
function lookup(out: RawDiarizedSegment[]) {
  const sorted = [...out].sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  return (a: number, b: number): string | null => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if ((sorted[m]!.start ?? 0) < a - 60) lo = m + 1;
      else hi = m;
    }
    let best: string | null = null;
    let top = 0;
    for (let i = lo; i < sorted.length && (sorted[i]!.start ?? 0) < b; i++) {
      const s = sorted[i]!;
      const o = Math.min(b, s.end ?? 0) - Math.max(a, s.start ?? 0);
      if (o > top) {
        top = o;
        best = s.speaker;
      }
    }
    return best;
  };
}

function found(st: Stretch, k: number, out: RawDiarizedSegment[], counted: boolean): Found[] {
  const by = new Map<string, Found>();
  const first = st.pieces[0]!;
  const last = st.pieces[st.pieces.length - 1]!;
  for (const s of out) {
    let f = by.get(s.speaker);
    if (!f) by.set(s.speaker, (f = { stretch: k, label: s.speaker, sec: 0, prints: [], refs: new Map(), edges: [] }));
    f.sec += Math.max(0, (s.end ?? 0) - (s.start ?? 0));
    if ((s.start ?? 0) < first.offset + first.length || (s.end ?? 0) > last.offset) f.edges.push(s);
  }
  const who = lookup(out);
  const windows = new Map<string, ArrayLike<number>[]>();
  const mixed = new Set<Found>();
  for (const p of st.pieces) {
    // With a requested count, one heard voice may have been split in two: its print then fits neither.
    const split = new Set<string>();
    if (counted && p.windows?.length) {
      const into = new Map<string, Map<string, number>>();
      for (const s of p.raw) {
        const a = p.offset + (s.start ?? 0);
        const b = p.offset + (s.end ?? s.start ?? 0);
        const label = who(a, b);
        if (!label) continue;
        const m = into.get(s.speaker) ?? into.set(s.speaker, new Map()).get(s.speaker)!;
        m.set(label, (m.get(label) ?? 0) + (b - a));
      }
      for (const [label, m] of into) {
        const total = [...m.values()].reduce((x, y) => x + y, 0);
        if ([...m.values()].filter((t) => t >= 2 && t >= total * 0.2).length > 1) split.add(label);
      }
    }
    for (const s of p.raw) {
      const a = p.offset + (s.start ?? 0);
      const b = p.offset + (s.end ?? s.start ?? 0);
      const f = by.get(who(a, b) ?? "");
      if (!f) continue;
      const vec = p.voices?.[s.speaker]?.vec;
      if (vec?.length) f.prints.push(vec);
      if (split.has(s.speaker)) mixed.add(f);
      if (isRef(s.speaker)) f.refs.set(s.speaker, (f.refs.get(s.speaker) ?? 0) + (b - a));
    }
    for (const w of p.windows ?? []) {
      const label = who(p.offset + w.t, p.offset + w.t + w.d);
      if (!label || !by.has(label)) continue;
      const v = unpackVoice(w.v);
      if (v.length) (windows.get(label) ?? windows.set(label, []).get(label)!).push(v);
    }
  }
  for (const f of by.values()) {
    const own = windows.get(f.label) ?? [];
    if (mixed.has(f) && own.length >= SHARES) f.prints = own;
    else if (f.prints.length < SHARES) f.prints.push(...own);
  }
  return [...by.values()];
}

/** One label for each voice over all stretches. */
function linkStretches(all: Found[], sts: Stretch[], count?: number): Map<Found, string> {
  const names = new Map<Found, string>();
  const key = (f: Found) => `${f.stretch}:${f.label}`;
  const printed = all.filter((f) => f.prints.length);
  if (!printed.length) {
    // Without prints only the engine's own labels carry over.
    if (!count) for (const f of all) names.set(f, f.label);
    else {
      const total = new Map<string, number>();
      for (const f of all) total.set(f.label, (total.get(f.label) ?? 0) + f.sec);
      const kept = [...total].sort((a, b) => b[1] - a[1]).slice(0, count).map(([l]) => l);
      for (const f of all) names.set(f, kept.includes(f.label) ? f.label : kept[0]!);
    }
    return names;
  }

  const refOf = (f: Found) => [...f.refs].sort((a, b) => b[1] - a[1])[0]?.[0];
  const synthetic: Piece[] = [];
  sts.forEach((_, k) => {
    const mine = printed.filter((f) => f.stretch === k);
    const used = new Set<string>();
    const labels = mine.map((f, i) => {
      const r = refOf(f);
      const l = r && !used.has(r) ? r : `0_${k}:${i}`;
      used.add(l);
      return l;
    });
    for (let j = 0; j < SHARES; j++) {
      const piece: Piece = { offset: synthetic.length * 1000, length: 900, raw: [], voices: {} };
      mine.forEach((f, i) => {
        // A brief voice gets a single stand-in, so it may still join another one.
        const brief = f.sec < SHARES * 5;
        if (brief && j > 0) return;
        const share = brief ? f.prints : f.prints.filter((_, n) => n % SHARES === j);
        const sec = brief ? Math.max(0.1, f.sec) : Math.min(200, f.sec / SHARES);
        const start = (i * 200) % 700;
        piece.raw.push({ speaker: labels[i]!, text: key(f), start, end: start + sec });
        piece.voices![labels[i]!] = { vec: mean(share.length ? share : f.prints) };
      });
      if (piece.raw.length) synthetic.push(piece);
    }
  });
  const byKey = new Map(printed.map((f) => [key(f), f]));
  for (const p of linkSpeakers(synthetic, count)) for (const s of p.raw) names.set(byKey.get(s.text)!, s.speaker);

  // Voices left without a print follow the same voice in the shared part, or the same reference.
  const overlap = (a: Found, b: Found) => {
    let t = 0;
    for (const x of a.edges) for (const y of b.edges) t += Math.max(0, Math.min(x.end ?? 0, y.end ?? 0) - Math.max(x.start ?? 0, y.start ?? 0));
    return t;
  };
  const weight = new Map<string, number>();
  for (const f of printed) weight.set(names.get(f)!, (weight.get(names.get(f)!) ?? 0) + f.sec);
  const loudest = [...weight].sort((a, b) => b[1] - a[1])[0]![0];
  for (const f of all) {
    if (names.has(f)) continue;
    const r = refOf(f);
    let best = loudest;
    let top = 0;
    for (const g of printed) {
      const score = (Math.abs(g.stretch - f.stretch) === 1 ? overlap(f, g) : 0) + (r && refOf(g) === r ? 1 : 0);
      if (score > top) {
        top = score;
        best = names.get(g)!;
      }
    }
    names.set(f, best);
  }
  return names;
}

/** Same as the plain assembly, in bounded time and memory for recordings of many hours. */
export function assemblePieces(input: Piece[], speakerCount?: number): RawDiarizedSegment[] {
  const end = input.reduce((m, p) => Math.max(m, p.offset + p.length), 0);
  if (end <= SESSION_AUDIO_SECONDS + MAX_AUDIO_TOLERANCE_SECONDS || input.length < 4) return assembleAll(input, speakerCount);
  const pieces = [...input].sort((a, b) => a.offset - b.offset);
  const sts = stretches(pieces);
  if (sts.length < 2) return assembleAll(input, speakerCount);

  const outs = sts.map((st) => assembleAll(st.pieces, speakerCount));
  const keep = (k: number) => outs[k]!.filter((s) => mid(s) >= sts[k]!.from && mid(s) < sts[k]!.to);
  if (speakerCount === 1) return sts.flatMap((_, k) => keep(k).map((s) => ({ ...s, speaker: "S1" })));

  const all = sts.flatMap((st, k) => found(st, k, outs[k]!, (speakerCount ?? 0) > 1));
  const names = linkStretches(all, sts, speakerCount);
  const map = new Map(all.map((f) => [`${f.stretch}|${f.label}`, names.get(f)!]));
  return sts.flatMap((_, k) => keep(k).map((s) => ({ ...s, speaker: map.get(`${k}|${s.speaker}`) ?? s.speaker })));
}
