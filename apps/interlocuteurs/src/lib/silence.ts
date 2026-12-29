/** Find quiet moments in 16 kHz PCM where a cut is least likely to break a word. */

import { PCM_RATE } from "./audio-limits";

const FRAME = PCM_RATE / 50; // 20 ms
/** Half-width of the window whose loudness is compared (300 ms in all). */
const HALF = 7;
/** A candidate must be this much quieter than the speech around it. */
const MIN_DEPTH_DB = 12;
/** Cost, in dB, of moving to the far end of the search range. */
const DRIFT_DB = 6;

/**
 * Sample offset, inside `pcm`, of the best pause between `lo` and `hi`.
 * Returns `preferred` when the range holds no clear pause.
 */
export function quietestCut(pcm: Uint8Array, lo: number, hi: number, preferred: number): number {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const frames = Math.floor(pcm.length / 2 / FRAME);
  if (frames < 4 * HALF || hi <= lo) return preferred;
  const db = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let e = 0;
    for (let i = 0; i < FRAME; i++) {
      const v = view.getInt16((f * FRAME + i) * 2, true);
      e += v * v;
    }
    db[f] = 10 * Math.log10(e / FRAME + 10);
  }
  const sorted = Float64Array.from(db).sort();
  const loud = sorted[Math.floor(frames * 0.9)]!;
  const acc = new Float64Array(frames + 1);
  for (let f = 0; f < frames; f++) acc[f + 1] = acc[f]! + db[f]!;

  const reach = Math.max(preferred - lo, hi - preferred, 1);
  let best = preferred;
  let bestCost = Infinity;
  for (let f = Math.ceil(lo / FRAME); f * FRAME <= hi && f < frames; f++) {
    const a = Math.max(0, f - HALF);
    const b = Math.min(frames, f + HALF + 1);
    const level = (acc[b]! - acc[a]!) / (b - a);
    if (loud - level < MIN_DEPTH_DB) continue;
    const at = f * FRAME;
    const cost = level + (DRIFT_DB * Math.abs(at - preferred)) / reach;
    if (cost < bestCost) {
      bestCost = cost;
      best = at;
    }
  }
  return best;
}
