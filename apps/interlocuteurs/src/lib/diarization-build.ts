import type {
  DiarizationMethod,
  DiarizationResult,
  DiarizationSegment,
  DiarizationSpeaker,
  RawDiarizedSegment,
  SpeakerId,
} from "./diarization-types";

/** Turns shorter than this (seconds) are flagged for clinical short-answer review. */
export const SHORT_TURN_SEC = 1.2;

/** Merge gap for Markdown turns only — timeline keeps atomic segments. */
export const TURN_MERGE_GAP_SEC = 2;
/** Longer allowance when the sentence carries on across the pause. */
export const MID_SENTENCE_GAP_SEC = 5;

function midSentence(before: string, after: string): boolean {
  return !/[.?!…]["»”)]?$/.test(before) && /^\p{Ll}/u.test(after);
}

function speakerKey(raw: string): string {
  return (raw || "A").trim().toUpperCase() || "A";
}

function isHumanLabel(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^\d+(?:_\d+)?:[A-Za-z0-9_-]+$/.test(trimmed)) return false;
  if (/^[A-Z]$/.test(trimmed) || /^S\d+$/.test(trimmed)) return false;
  if (/^SPEAKER[_\s]?\d+$/i.test(trimmed)) return false;
  return trimmed.length > 2;
}

/**
 * Map raw engine labels (A, B, 0:A, SPEAKER_00…) to stable ids + FR labels.
 * Human names already in the stream are kept.
 */
export function mapSpeakers(
  rawSpeakers: string[],
): { speakers: DiarizationSpeaker[]; idFor: (raw: string) => SpeakerId } {
  const keyToId = new Map<string, SpeakerId>();
  const speakers: DiarizationSpeaker[] = [];
  let next = 1;

  const idFor = (raw: string): SpeakerId => {
    const trimmed = (raw || "A").trim() || "A";
    if (isHumanLabel(trimmed)) {
      const key = `name:${trimmed.toLowerCase()}`;
      let id = keyToId.get(key);
      if (!id) {
        id = `spk_${speakers.length}`;
        keyToId.set(key, id);
        speakers.push({ id, label: trimmed });
      }
      return id;
    }
    const key = speakerKey(trimmed);
    let id = keyToId.get(key);
    if (!id) {
      id = `spk_${speakers.length}`;
      keyToId.set(key, id);
      speakers.push({ id, label: `Locuteur ${next++}` });
    }
    return id;
  };

  for (const raw of rawSpeakers) idFor(raw);
  return { speakers, idFor };
}

function intervalsOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  return aStart < bEnd && bStart < aEnd;
}

/** Mark overlapping cross-speaker intervals (precision priority for clinical audio). */
export function markOverlaps(segments: DiarizationSegment[]): void {
  const sorted = segments.every((s, i) => !i || segments[i - 1]!.start <= s.start);
  for (let i = 0; i < segments.length; i++) {
    const a = segments[i]!;
    for (let j = i + 1; j < segments.length; j++) {
      const b = segments[j]!;
      if (sorted && b.start >= a.end) break;
      if (a.speakerId === b.speakerId) continue;
      if (intervalsOverlap(a.start, a.end, b.start, b.end)) {
        a.overlap = true;
        b.overlap = true;
      }
    }
  }
}

/**
 * Build a structured diarization result from engine segments.
 * Preserves short turns; does not merge for the timeline.
 */
export function buildDiarizationResult(opts: {
  title: string;
  createdAt?: string;
  method: DiarizationMethod | string;
  raw: RawDiarizedSegment[];
}): DiarizationResult {
  const createdAt = opts.createdAt || new Date().toISOString();
  const usable = opts.raw
    .map((s) => ({
      speaker: (s.speaker || "A").trim() || "A",
      text: (s.text || "").trim(),
      start: typeof s.start === "number" && Number.isFinite(s.start) ? s.start : 0,
      end:
        typeof s.end === "number" && Number.isFinite(s.end)
          ? s.end
          : typeof s.start === "number" && Number.isFinite(s.start)
            ? s.start
            : 0,
      confidence:
        typeof s.confidence === "number" && Number.isFinite(s.confidence)
          ? Math.min(1, Math.max(0, s.confidence))
          : undefined,
    }))
    .filter((s) => s.text);

  // Ensure end >= start; pad zero-length with a tiny epsilon for timeline render.
  for (const s of usable) {
    if (s.end < s.start) {
      const t = s.start;
      s.start = s.end;
      s.end = t;
    }
    if (s.end === s.start) s.end = s.start + 0.05;
  }

  usable.sort((a, b) => a.start - b.start || a.end - b.end);

  const { speakers, idFor } = mapSpeakers(usable.map((s) => s.speaker));

  const segments: DiarizationSegment[] = usable.map((s, i) => {
    const duration = s.end - s.start;
    return {
      id: `seg_${i}`,
      speakerId: idFor(s.speaker),
      start: s.start,
      end: s.end,
      text: s.text,
      confidence: s.confidence,
      shortTurn: duration < SHORT_TURN_SEC,
    };
  });

  markOverlaps(segments);

  const durationSec = segments.reduce((m, s) => Math.max(m, s.end), 0);

  return {
    title: opts.title.trim() || "Diarisation",
    createdAt,
    method: opts.method,
    speakers,
    segments,
    durationSec,
    rawSegmentCount: segments.length,
  };
}

/** Rename a speaker label in-place (returns a new result object). */
export function renameSpeaker(
  result: DiarizationResult,
  speakerId: SpeakerId,
  label: string,
): DiarizationResult {
  const nextLabel = label.trim() || "Locuteur";
  return {
    ...result,
    speakers: result.speakers.map((s) =>
      s.id === speakerId ? { ...s, label: nextLabel } : s,
    ),
  };
}

/** Whether another speaker talks between two moments. Long results are searched by time. */
function crossTalk(segments: DiarizationSegment[]): (speakerId: string, from: number, to: number) => boolean {
  const talks = (o: DiarizationSegment, id: string, from: number, to: number) => o.speakerId !== id && o.start < to && o.end > from;
  if (segments.length < 2000) return (id, from, to) => segments.some((o) => talks(o, id, from, to));
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  const reach: number[] = [];
  sorted.forEach((s, i) => reach.push(Math.max(i ? reach[i - 1]! : -Infinity, s.end)));
  return (id, from, to) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (sorted[m]!.start < to) lo = m + 1;
      else hi = m;
    }
    for (let i = lo - 1; i >= 0 && reach[i]! > from; i--) if (talks(sorted[i]!, id, from, to)) return true;
    return false;
  };
}

/** Merge consecutive same-speaker segments for Markdown / readable turns. */
export function resultToTurns(
  result: DiarizationResult,
): {
  speakerId: string;
  speaker: string;
  text: string;
  start: number;
  end: number;
}[] {
  const labelOf = new Map(result.speakers.map((s) => [s.id, s.label]));
  const turns: {
    speakerId: string;
    speaker: string;
    text: string;
    start: number;
    end: number;
  }[] = [];

  const between = crossTalk(result.segments);
  for (const seg of result.segments) {
    const speaker = labelOf.get(seg.speakerId) || "Locuteur";
    const last = turns[turns.length - 1];
    if (
      last &&
      last.speakerId === seg.speakerId &&
      seg.start - last.end <= (midSentence(last.text, seg.text) ? MID_SENTENCE_GAP_SEC : TURN_MERGE_GAP_SEC) &&
      // Another speaker still talking through the pause keeps the turns apart.
      !between(seg.speakerId, last.end, seg.start)
    ) {
      last.text = `${last.text} ${seg.text}`.trim();
      last.end = Math.max(last.end, seg.end);
    } else {
      turns.push({
        speakerId: seg.speakerId,
        speaker,
        text: seg.text,
        start: seg.start,
        end: seg.end,
      });
    }
  }
  return turns;
}

/** Apply renamed speaker map onto a result (from UI local edits). */
export function withSpeakerLabels(
  result: DiarizationResult,
  labels: Record<string, string>,
): DiarizationResult {
  return {
    ...result,
    speakers: result.speakers.map((s) => ({
      ...s,
      label: (labels[s.id] ?? s.label).trim() || s.label,
    })),
  };
}
