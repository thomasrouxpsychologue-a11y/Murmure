/** Count distinct voices from unit-length embeddings, before any transcription. */

import { MAX_SPEAKER_COUNT } from "./import-options";

/** Samples above this similarity are the same voice. Matches voice-refs. */
const SAME = 0.52;

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

/**
 * Number of voice groups in `vecs`, from 1 to MAX_SPEAKER_COUNT.
 * An empty list means the recording had too little speech to compare: propose 1.
 */
export function countSpeakerVoices(vecs: number[][]): number {
  const found = vecs.filter((v) => v.length > 1);
  if (found.length <= 1) return 1;
  let groups = found.map((_, i) => [i]);
  const sim = (g: number[], h: number[]) => {
    let s = 0;
    for (const i of g) for (const j of h) s += dot(found[i]!, found[j]!);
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
  return Math.min(MAX_SPEAKER_COUNT, Math.max(1, groups.length));
}
