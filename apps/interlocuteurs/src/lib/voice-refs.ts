/**
 * Pick one short sample of each main voice before any transcription, so that
 * every part of an import can start at once with the same voice references.
 */

import { PCM_RATE } from "./audio-limits";
import { embedClip } from "./voice-embedding";

const CLIP_SEC = 3.5;
const HALF_SEC = 2;
const CANDIDATES = 14;
const FRAME = PCM_RATE / 20;
/** Both halves of a sample must sound like one voice. */
const STEADY = 0.45;
/** Samples above this similarity are grouped as one voice. */
const SAME = 0.52;
/** A further reference must differ clearly from those already chosen. */
const DISTINCT = 0.47;
const MIN_GROUP = 2;

export type Clip = { at: number; pcm: Uint8Array };

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

/** Stretches of the recording, in samples, to search for voice samples. */
export function searchRanges(samples: number): { from: number; to: number }[] {
  const width = Math.min(samples / CANDIDATES, 10 * PCM_RATE);
  const n = Math.min(CANDIDATES, Math.floor(samples / (CLIP_SEC * PCM_RATE)));
  return Array.from({ length: n }, (_, i) => {
    const cell = samples / n;
    const w = Math.floor(Math.min(cell, width));
    const from = Math.floor(i * cell + (cell - w) / 2);
    return { from, to: from + w };
  });
}

function levels(pcm: Uint8Array): number[] {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const out: number[] = [];
  for (let f = 0; (f + 1) * FRAME * 2 <= pcm.length; f++) {
    let e = 0;
    for (let i = 0; i < FRAME; i += 2) {
      const v = view.getInt16((f * FRAME + i) * 2, true);
      e += v * v;
    }
    out.push(Math.sqrt(e / (FRAME / 2)));
  }
  return out;
}

/** The most continuously voiced clip of each stretch. */
export function candidateClips(stretches: Clip[]): Clip[] {
  const all = stretches.map((s) => levels(s.pcm));
  const sorted = all.flat().sort((a, b) => a - b);
  const loud = sorted[Math.floor(sorted.length * 0.9)] ?? 0;
  if (loud < 60) return [];
  const gate = Math.max(40, loud * 0.15);
  const span = CLIP_SEC * 20;
  const out: Clip[] = [];
  all.forEach((lv, k) => {
    if (lv.length < span) return;
    const pre = [0];
    for (const v of lv) pre.push(pre.at(-1)! + (v > gate ? 1 : 0));
    let best = -1;
    let top = 0;
    for (let f = 0; f + span <= lv.length; f += 2) {
      const on = pre[f + span]! - pre[f]!;
      if (on > top) {
        top = on;
        best = f;
      }
    }
    if (best < 0 || top < span * 0.5) return;
    const s = stretches[k]!;
    out.push({ at: s.at + best * FRAME, pcm: s.pcm.subarray(best * FRAME * 2, (best + span) * FRAME * 2) });
  });
  return out;
}

/** Choose up to `max` clips, each of a different voice. Returns null when voices cannot be compared. */
export async function pickVoiceRefs(stretches: Clip[], max: number, budgetMs: number, embed = embedClip): Promise<Clip[] | null> {
  const start = Date.now();
  const deadline = start + budgetMs;
  const searchEnd = start + budgetMs * 0.75;
  const clips = candidateClips(stretches);
  // Spread the order so a search cut short still covers the recording.
  const order = [0, 2, 1, 3].flatMap((p) => clips.filter((_, i) => i % 4 === p));
  const found: { clip: Clip; vec: number[] }[] = [];
  for (const clip of order) {
    if (Date.now() >= searchEnd) break;
    const vec = await embed(clip.pcm, deadline - Date.now());
    if (!vec) {
      if (!found.length) return null;
      break;
    }
    found.push({ clip, vec });
  }

  let groups = found.map((_, i) => [i]);
  const sim = (g: number[], h: number[]) => {
    let s = 0;
    for (const i of g) for (const j of h) s += dot(found[i]!.vec, found[j]!.vec);
    return s / (g.length * h.length);
  };
  for (;;) {
    let top = SAME;
    let at: [number, number] | null = null;
    for (let i = 0; i < groups.length; i++) {
      for (let j = 0; j < i; j++) {
        const s = sim(groups[i]!, groups[j]!);
        if (s >= top) {
          top = s;
          at = [j, i];
        }
      }
    }
    if (!at) break;
    const [j, i] = at;
    groups[j] = [...groups[j]!, ...groups[i]!];
    groups = groups.filter((_, k) => k !== i);
  }

  const half = HALF_SEC * PCM_RATE * 2;
  const steady = async (pcm: Uint8Array) => {
    const a = await embed(pcm.subarray(0, half), deadline - Date.now());
    const b = a && (await embed(pcm.subarray(pcm.length - half), deadline - Date.now()));
    return Boolean(a && b && dot(a, b) >= STEADY);
  };
  const chosen: number[][] = [];
  const out: Clip[] = [];
  for (const g of groups.sort((x, y) => y.length - x.length)) {
    if (chosen.length >= max || g.length < MIN_GROUP) break;
    if (!chosen.every((c) => sim(c, g) < DISTINCT)) continue;
    const centre = (i: number) => g.reduce((s, j) => s + dot(found[i]!.vec, found[j]!.vec), 0);
    for (const i of [...g].sort((x, y) => centre(y) - centre(x)).slice(0, 2)) {
      if (await steady(found[i]!.clip.pcm)) {
        chosen.push(g);
        out.push(found[i]!.clip);
        break;
      }
    }
  }
  return out.sort((x, y) => x.at - y.at);
}
