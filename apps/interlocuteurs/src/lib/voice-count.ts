/** Count distinct voices from unit-length embeddings, before any transcription. */

import { MAX_SPEAKER_COUNT } from "./import-options";

/** Samples above this similarity are the same voice. Matches voice-refs. */
const SAME = 0.52;
/**
 * Two short clips of one quieter voice can score only about 0.20 with each other,
 * and well under that against the other speaker. They are one person when they
 * match each other more clearly than either matches an established voice.
 */
const LEFTOVER = 0.18;
const MARGIN = 0.06;
/** A lone clip joins a voice already heard when the match is already close. */
const ATTACH = 0.22;
/** With no repeated voice yet, clips this close are still one person. */
const UNSURE = 0.32;

type Group = number[];

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

function similarity(found: number[][], g: Group, h: Group): number {
  let s = 0;
  for (const i of g) for (const j of h) s += dot(found[i]!, found[j]!);
  return s / (g.length * h.length);
}

/** Merge the closest pair at or above `threshold` until none remains. */
function mergeClosest(found: number[][], groups: Group[], threshold: number): Group[] {
  let next = groups.map((g) => [...g]);
  for (;;) {
    let top = threshold;
    let at: [number, number] | null = null;
    for (let i = 0; i < next.length; i++) {
      for (let j = 0; j < i; j++) {
        const s = similarity(found, next[i]!, next[j]!);
        if (s >= top) {
          top = s;
          at = [j, i];
        }
      }
    }
    if (!at) break;
    const [j, i] = at;
    next[j] = [...next[j]!, ...next[i]!];
    next = next.filter((_, k) => k !== i);
  }
  return next;
}

function bestMatch(found: number[][], lone: Group, groups: Group[]): { at: number; score: number } {
  let at = -1;
  let score = -1;
  for (let i = 0; i < groups.length; i++) {
    const s = similarity(found, lone, groups[i]!);
    if (s > score) {
      score = s;
      at = i;
    }
  }
  return { at, score };
}

/**
 * Place clips that did not join a repeated voice. A clip closer to another
 * leftover than to any established voice stays with that leftover. A clip
 * closer to an established voice joins it when the match is already close.
 */
function placeLeftovers(found: number[][], established: Group[], leftovers: Group[]): Group[] {
  const voices = established.map((g) => [...g]);
  const loose = leftovers.map((g) => [...g]);
  for (;;) {
    let moved = false;
    for (let i = 0; i < loose.length && !moved; i++) {
      const lone = loose[i]!;
      const voice = bestMatch(found, lone, voices);
      let peerAt = -1;
      let peerScore = -1;
      for (let k = 0; k < loose.length; k++) {
        if (k === i) continue;
        const s = similarity(found, lone, loose[k]!);
        if (s > peerScore) {
          peerScore = s;
          peerAt = k;
        }
      }
      if (peerAt >= 0 && peerScore >= LEFTOVER && peerScore >= voice.score + MARGIN) {
        const a = Math.min(i, peerAt);
        const b = Math.max(i, peerAt);
        loose[a] = [...loose[a]!, ...loose[b]!];
        loose.splice(b, 1);
        moved = true;
      } else if (voice.at >= 0 && voice.score >= ATTACH && voice.score >= peerScore) {
        voices[voice.at] = [...voices[voice.at]!, ...lone];
        loose.splice(i, 1);
        moved = true;
      }
    }
    if (!moved) break;
  }
  return [...voices, ...loose];
}

/**
 * Number of voice groups in `vecs`, from 1 to MAX_SPEAKER_COUNT.
 * An empty list means the recording had too little speech to compare: propose 1.
 */
export function countSpeakerVoices(vecs: number[][]): number {
  const found = vecs.filter((v) => v.length > 1);
  if (found.length <= 1) return 1;
  const grouped = mergeClosest(
    found,
    found.map((_, i) => [i]),
    SAME,
  );
  const established = grouped.filter((g) => g.length >= 2);
  const leftovers = grouped.filter((g) => g.length < 2);
  const groups = established.length
    ? placeLeftovers(found, established, leftovers)
    : mergeClosest(found, leftovers, UNSURE);
  return Math.min(MAX_SPEAKER_COUNT, Math.max(1, groups.length));
}
