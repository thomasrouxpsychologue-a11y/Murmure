/**
 * Give each voice one label across all parts of an import.
 *
 * Every part is diarized on its own. Voices are grouped afterwards from
 * three clues: their voice embedding, the reference label OpenAI gave them,
 * and speech that two neighbouring parts both heard in their overlap.
 */

import type { Piece } from "./stitch";

export type Voice = { vec: number[] };

/** Average cosine similarity above which two groups are the same voice. */
const SAME_VOICE = 0.5;
/** Two voices the engine told apart inside one part need more evidence. */
const SAME_VOICE_IN_PART = 0.58;
/** Bonus when OpenAI matched both voices to the same reference. */
const SHARED_REF_BONUS = 0.15;
/** Bonus when both voices cover the same speech in an overlap. */
const OVERLAP_BONUS = 0.3;
/** Voices with less speech than this join a group but never found one. */
const ANCHOR_SEC = 2.5;
/** Below this, a voice without a match is attached to the closest group. */
const MIN_NEW_VOICE_SEC = 4;
const MIN_ATTACH = 0.3;
/**
 * With a requested count, voices this similar are still kept together.
 * Holding closer ones apart to reach the count mostly cuts one person in two.
 */
const IDENTICAL_VOICE = 0.55;
/** With fewer voices than requested, a voice this brief may found a group when it resembles none. */
const MIN_FOUNDING_SEC = 1.2;

type Node = {
  piece: number;
  label: string;
  sec: number;
  vec: number[] | null;
  spans: [number, number][];
};
type Group = { nodes: number[]; sec: number };

const isRef = (label: string) => /^S\d+$/.test(label);

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

function shared(a: Node, b: Node): number {
  let s = 0;
  for (const [a0, a1] of a.spans) for (const [b0, b1] of b.spans) s += Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
  return s;
}

function collect(pieces: Piece[]): Node[] {
  const nodes: Node[] = [];
  pieces.forEach((p, piece) => {
    const by = new Map<string, Node>();
    for (const s of p.raw) {
      if (!(s.text || "").trim()) continue;
      const label = s.speaker || "A";
      const start = p.offset + (s.start ?? 0);
      const end = Math.max(start, p.offset + (s.end ?? s.start ?? 0));
      let n = by.get(label);
      if (!n) {
        const v = p.voices?.[label];
        n = { piece, label, sec: 0, vec: v?.vec?.length ? v.vec : null, spans: [] };
        by.set(label, n);
        nodes.push(n);
      }
      n.sec += end - start;
      n.spans.push([start, end]);
    }
  });
  return nodes;
}

export function linkSpeakers(input: Piece[], speakerCount?: number): Piece[] {
  const pieces = [...input].sort((a, b) => a.offset - b.offset);
  const nodes = collect(pieces);
  const target = speakerCount && speakerCount > 0 ? speakerCount : 0;
  if (!nodes.length) return pieces;
  if (target === 1) return relabel(pieces, () => "S1");
  if (!nodes.some((n) => n.vec)) return target ? capLabels(pieces, nodes, target) : pieces;

  const N = nodes.length;
  const pair = new Float32Array(N * N);
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < i; j++) {
      const a = nodes[i]!;
      const b = nodes[j]!;
      if (!a.vec || !b.vec) continue;
      let s = dot(a.vec, b.vec);
      if (a.piece !== b.piece) {
        if (a.label === b.label && isRef(a.label)) s += SHARED_REF_BONUS;
        if (Math.abs(a.piece - b.piece) === 1 && shared(a, b) >= 0.5) s += OVERLAP_BONUS;
      }
      pair[i * N + j] = pair[j * N + i] = s;
    }
  }
  const score = (g: Group, h: Group) => {
    let s = 0;
    for (const i of g.nodes) for (const j of h.nodes) s += pair[i * N + j]!;
    return s / (g.nodes.length * h.nodes.length);
  };
  const together = (g: Group, h: Group) => g.nodes.some((i) => h.nodes.some((j) => nodes[i]!.piece === nodes[j]!.piece));
  // A short stray split inside a part says little about who is who.
  const clash = (g: Group, h: Group) =>
    g.nodes.some((i) => nodes[i]!.sec >= MIN_NEW_VOICE_SEC && h.nodes.some((j) => nodes[j]!.piece === nodes[i]!.piece && nodes[j]!.sec >= MIN_NEW_VOICE_SEC));

  let anchors = nodes.map((_, i) => i).filter((i) => nodes[i]!.vec && nodes[i]!.sec >= ANCHOR_SEC);
  if (!anchors.length) anchors = nodes.map((_, i) => i).filter((i) => nodes[i]!.vec);
  let groups: Group[] = anchors.map((i) => ({ nodes: [i], sec: nodes[i]!.sec }));

  // Agglomerative clustering on cached group similarities.
  const G = groups.length;
  const sim = new Float32Array(G * G);
  const hit = new Uint8Array(G * G);
  for (let i = 0; i < G; i++) {
    for (let j = 0; j < i; j++) {
      sim[i * G + j] = sim[j * G + i] = pair[anchors[i]! * N + anchors[j]!]!;
      hit[i * G + j] = hit[j * G + i] = clash(groups[i]!, groups[j]!) ? 1 : 0;
    }
  }
  const alive = new Set(groups.map((_, i) => i));
  const merge = (i: number, j: number) => {
    const a = groups[i]!;
    const b = groups[j]!;
    const na = a.nodes.length;
    const nb = b.nodes.length;
    for (const k of alive) {
      if (k === i || k === j) continue;
      sim[i * G + k] = sim[k * G + i] = (sim[i * G + k]! * na + sim[j * G + k]! * nb) / (na + nb);
      hit[i * G + k] = hit[k * G + i] = hit[i * G + k]! | hit[j * G + k]!;
    }
    a.nodes.push(...b.nodes);
    a.sec += b.sec;
    alive.delete(j);
  };
  const best = (forced: boolean) => {
    let top = -Infinity;
    let at: [number, number] | null = null;
    const list = [...alive];
    for (let x = 0; x < list.length; x++) {
      for (let y = 0; y < x; y++) {
        const i = list[y]!;
        const j = list[x]!;
        const s = sim[i * G + j]!;
        const c = hit[i * G + j]!;
        const margin = forced ? s - (c ? 0.3 : 0) : s - (c ? SAME_VOICE_IN_PART : SAME_VOICE);
        if ((forced || margin >= 0) && margin > top) {
          top = margin;
          at = [i, j];
        }
      }
    }
    return at ? { at, margin: top } : null;
  };
  for (;;) {
    const b = best(false);
    if (!b) break;
    if (target && alive.size <= target && b.margin + SAME_VOICE < IDENTICAL_VOICE) break;
    merge(...b.at);
  }
  if (target) {
    while (alive.size > target) merge(...best(true)!.at);
    // A quiet participant often speaks only briefly in each part.
    while (alive.size < target) {
      let pick = -1;
      let low = MIN_ATTACH;
      nodes.forEach((n, i) => {
        if (!n.vec || n.sec >= ANCHOR_SEC || n.sec < MIN_FOUNDING_SEC || anchors.includes(i)) return;
        const one: Group = { nodes: [i], sec: n.sec };
        const top = Math.max(...[...alive].map((k) => score(one, groups[k]!)));
        if (top < low) {
          low = top;
          pick = i;
        }
      });
      if (pick < 0) break;
      alive.add(groups.push({ nodes: [pick], sec: nodes[pick]!.sec }) - 1);
      anchors.push(pick);
    }
  } else {
    // A brief voice heard in a single part is far more often a stray split.
    for (const i of [...alive].sort((x, y) => groups[x]!.sec - groups[y]!.sec)) {
      const g = groups[i]!;
      if (alive.size < 2 || g.nodes.length > 1 || g.sec >= MIN_NEW_VOICE_SEC) continue;
      let to = -1;
      let top = -Infinity;
      for (const k of alive) {
        if (k === i) continue;
        const s = sim[i * G + k]! - (hit[i * G + k] ? 0.15 : 0);
        if (s > top) {
          top = s;
          to = k;
        }
      }
      if (to >= 0 && top >= MIN_ATTACH) merge(to, i);
    }
  }
  groups = [...alive].map((i) => groups[i]!);

  const owner = new Int32Array(N).fill(-1);
  groups.forEach((g, k) => g.nodes.forEach((i) => (owner[i] = k)));
  const cores = groups.map((g) => ({ nodes: [...g.nodes], sec: g.sec }));

  const rest = nodes.map((_, i) => i).filter((i) => owner[i]! < 0).sort((a, b) => nodes[b]!.sec - nodes[a]!.sec);
  for (const i of rest) {
    const n = nodes[i]!;
    const one: Group = { nodes: [i], sec: n.sec };
    let pick = -1;
    let top = -Infinity;
    groups.forEach((g, k) => {
      let s = n.vec ? score(one, cores[k]!) : 0;
      if (!n.vec) {
        if (isRef(n.label) && g.nodes.some((j) => nodes[j]!.label === n.label)) s += 1;
        if (g.nodes.some((j) => Math.abs(nodes[j]!.piece - n.piece) === 1 && shared(n, nodes[j]!) > 0.1)) s += 1;
        s += 0.01 * Math.log1p(g.sec);
      }
      if (together(one, g)) s -= n.vec ? 0.1 : 0.5;
      if (s > top) {
        top = s;
        pick = k;
      }
    });
    owner[i] = pick;
    groups[pick]!.nodes.push(i);
  }

  // Number groups by first appearance.
  const names = new Map<number, string>();
  const byKey = new Map<string, string>();
  nodes.forEach((n, i) => {
    const k = owner[i]!;
    if (!names.has(k)) names.set(k, `S${names.size + 1}`);
    byKey.set(`${n.piece}|${n.label}`, names.get(k)!);
  });
  return relabel(pieces, (p, l) => byKey.get(`${p}|${l}`) ?? l);
}

function relabel(pieces: Piece[], name: (piece: number, label: string) => string): Piece[] {
  return pieces.map((p, i) => ({ ...p, raw: p.raw.map((s) => ({ ...s, speaker: name(i, s.speaker || "A") })) }));
}

/** Without embeddings: keep the most talkative labels and fold the others into them. */
function capLabels(pieces: Piece[], nodes: Node[], target: number): Piece[] {
  const total = new Map<string, number>();
  for (const n of nodes) total.set(n.label, (total.get(n.label) ?? 0) + n.sec);
  if (total.size <= target) return pieces;
  const kept = [...total].sort((a, b) => b[1] - a[1]).slice(0, target).map(([l]) => l);
  const map = new Map<string, string>();
  const used = new Map<number, Set<string>>();
  for (const n of nodes) if (kept.includes(n.label)) used.set(n.piece, (used.get(n.piece) ?? new Set()).add(n.label));
  for (const n of [...nodes].sort((a, b) => b.sec - a.sec)) {
    if (kept.includes(n.label)) continue;
    const taken = used.get(n.piece) ?? new Set<string>();
    const to = kept.find((l) => !taken.has(l)) ?? kept[0]!;
    used.set(n.piece, taken.add(to));
    map.set(`${n.piece}|${n.label}`, to);
  }
  return relabel(pieces, (p, l) => map.get(`${p}|${l}`) ?? l);
}
