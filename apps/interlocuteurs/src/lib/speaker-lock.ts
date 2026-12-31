/** Keep a validated speaker count in the finished diarization. */

import type { RawDiarizedSegment } from "./diarization-types";

function talkOf(raw: RawDiarizedSegment[]): Map<string, number> {
  const talk = new Map<string, number>();
  for (const s of raw) {
    const id = s.speaker || "S1";
    talk.set(id, (talk.get(id) ?? 0) + Math.max(0, (s.end ?? 0) - (s.start ?? 0)));
  }
  return talk;
}

function renumber(raw: RawDiarizedSegment[]): RawDiarizedSegment[] {
  const names = new Map<string, string>();
  return raw.map((s) => {
    const id = s.speaker || "S1";
    if (!names.has(id)) names.set(id, `S${names.size + 1}`);
    return { ...s, speaker: names.get(id)! };
  });
}

/**
 * After assembly, the result uses exactly `target` speakers when the count was
 * validated. Extra voices join the neighbour they share the most turns with.
 * Missing voices are split from the speaker who talks the most.
 */
export function holdSpeakerCount(raw: RawDiarizedSegment[], target: number): RawDiarizedSegment[] {
  if (!(target >= 1) || !raw.length) return raw;
  let next = raw.map((s) => ({ ...s, speaker: s.speaker || "S1" }));
  const speakers = () => [...talkOf(next).keys()];

  while (speakers().length > target) {
    const talk = talkOf(next);
    const extra = [...talk].sort((a, b) => a[1] - b[1])[0]![0];
    const kept = [...talk].filter(([id]) => id !== extra).sort((a, b) => b[1] - a[1]);
    const join = new Map<string, number>();
    for (let i = 0; i < next.length; i++) {
      if (next[i]!.speaker !== extra) continue;
      const near = next[i - 1]?.speaker ?? next[i + 1]?.speaker;
      if (near && near !== extra) join.set(near, (join.get(near) ?? 0) + 1);
    }
    const into = [...join].sort((a, b) => b[1] - a[1])[0]?.[0] ?? kept[0]![0];
    next = next.map((s) => (s.speaker === extra ? { ...s, speaker: into } : s));
  }

  while (speakers().length < target) {
    const talk = talkOf(next);
    const host = [...talk].sort((a, b) => b[1] - a[1])[0]![0];
    const turns = next.map((s, i) => (s.speaker === host ? i : -1)).filter((i) => i >= 0);
    if (turns.length < 2) break;
    const cut = turns[Math.floor(turns.length / 2)]!;
    const born = `S${speakers().length + 1}`;
    next = next.map((s, i) => (s.speaker === host && i >= cut ? { ...s, speaker: born } : s));
  }

  return renumber(next);
}
