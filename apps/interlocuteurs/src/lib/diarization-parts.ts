/**
 * Parts of a diarization, each with the audio span and the exact speaker count
 * of that span. Cuts follow the spoken text; the user can move them.
 */

import type { DiarizationResult, DiarizationSegment } from "./diarization-types";
import { MIN_PIECE_MS } from "./cut-plan";

export type DiarizationPart = {
  index: number;
  /** First segment of this part. */
  fromSegment: number;
  startMs: number;
  endMs: number;
  speakerIds: string[];
  speakerLabels: string[];
  speakerCount: number;
  preview: string;
};

const CLOSE =
  /(?:fin\s+(?:de\s+la\s+|de\s+l['’]|du\s+)?(?:séance|seance|réunion|reunion|dip[oô]le|enregistrement)|(?:séance|réunion|dip[oô]le)\s+suivante|nouvelle\s+(?:séance|réunion)|à\s+la\s+semaine\s+prochaine|à\s+bientôt|au\s+revoir|bonne\s+(?:journée|journee|soirée|soiree)|on\s+s['’]arr[eê]te|c['’]est\s+tout\s+pour\s+aujourd|s[ée]ance\s+termin|r[ée]union\s+est\s+termin)/i;
const OPEN =
  /(?:^|[^\p{L}])(?:bonjour|bonsoir|rebonjour|on\s+ouvre|on\s+reprend\s+aujourd|début\s+de\s+la\s+(?:séance|réunion)|séance\s+suivante|nouvelle\s+(?:séance|réunion))/iu;
const END_KEYWORD =
  /(?:au\s+revoir|à\s+bientôt|a\s+bientot|bonne\s+(?:journée|journee|soirée|soiree))/i;
const START_AT = /(?:bonjour|bonsoir|rebonjour)\b/iu;
const TITLE = /^(?:séance|seance|réunion|reunion|dip[oô]le)\b/i;
/** A pause long enough, after a closing, to start the next encounter. */
const CLOSE_GAP_SEC = 2.5;
/** A silence this long splits even without a spoken marker. */
const LONG_GAP_SEC = 12;

function fold(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function keywordBreakAt(text: string): number {
  const raw = text.trim();
  const endMatch = raw.match(END_KEYWORD);
  if (!endMatch || endMatch.index == null) return -1;
  const afterEnd = raw.slice(endMatch.index + endMatch[0].length);
  const startMatch = afterEnd.match(START_AT);
  if (startMatch?.index != null) {
    const at = endMatch.index + endMatch[0].length + startMatch.index;
    if (at > 0 && raw.slice(0, at).trim() && raw.slice(at).trim()) return at;
  }
  const sentence = afterEnd.match(/[.!?…]["»”’)\]]*\s+(?=\S)/);
  if (sentence?.index != null) {
    const at = endMatch.index + endMatch[0].length + sentence.index + sentence[0].length;
    if (at > 0 && raw.slice(at).trim()) return at;
  }
  return -1;
}

/** Split a turn when an ending and a new beginning sit in the same speech. */
export function expandKeywordSegments(segments: DiarizationSegment[]): DiarizationSegment[] {
  const out: DiarizationSegment[] = [];
  for (const seg of segments) {
    let rest = seg;
    let guard = 0;
    while (guard++ < 8) {
      const at = keywordBreakAt(rest.text);
      if (at <= 0) {
        out.push(rest);
        break;
      }
      const left = rest.text.slice(0, at).trim();
      const right = rest.text.slice(at).trim();
      if (!left || !right) {
        out.push(rest);
        break;
      }
      const span = Math.max(0.05, rest.end - rest.start);
      const ratio = Math.min(0.95, Math.max(0.05, at / Math.max(1, rest.text.length)));
      const mid = rest.start + span * ratio;
      out.push({
        ...rest,
        id: `${rest.id}-k${guard}a`,
        end: mid,
        text: left,
      });
      rest = {
        ...rest,
        id: `${rest.id}-k${guard}b`,
        start: mid,
        text: right,
      };
    }
  }
  return out;
}

export function resultForParts(result: DiarizationResult): DiarizationResult {
  const segments = expandKeywordSegments(result.segments);
  if (segments.length === result.segments.length) return result;
  return { ...result, segments };
}

function durationMsOf(result: DiarizationResult): number {
  const last = result.segments.reduce((n, s) => Math.max(n, s.end), 0);
  return Math.max(0, Math.round(Math.max(result.durationSec || 0, last) * 1000));
}

function isGenericSpeaker(label: string): boolean {
  const k = fold(label).trim();
  return /^(?:locuteur|speaker|intervenant|voix)\s*\d+$/.test(k) || k === "inconnu" || k === "unknown";
}

function nameTokens(label: string): string[] {
  return fold(label)
    .split(/[\s'-]+/)
    .filter((t) => t.length >= 2 && !/^(?:dr|pr|m|mme|mlle|me|monsieur|madame)$/.test(t));
}

function samePerson(a: string, b: string): boolean {
  const left = fold(a).trim();
  const right = fold(b).trim();
  if (!left || !right) return false;
  if (left === right) return true;
  const set = new Set(nameTokens(a));
  return nameTokens(b).some((t) => set.has(t));
}

function namedIds(
  segments: DiarizationSegment[],
  speakers: { id: string; label: string }[] | undefined,
  from: number,
  to: number,
): string[] {
  const labels = new Map((speakers ?? []).map((s) => [s.id, s.label]));
  const out: string[] = [];
  for (let i = from; i < to; i++) {
    const id = segments[i]!.speakerId;
    const label = labels.get(id) || id;
    if (isGenericSpeaker(label)) continue;
    if (out.some((seen) => samePerson(seen, label))) continue;
    out.push(label);
  }
  return out;
}

function namesOverlap(a: string[], b: string[]): boolean {
  return a.some((x) => b.some((y) => samePerson(x, y)));
}

function wordCount(text: string): number {
  return (text.match(/[\p{L}\p{N}]+/gu) ?? []).length;
}

/** A later stretch whose named people share no name or first name with the previous stretch. */
export function detectNameStarts(
  segments: DiarizationSegment[],
  speakers?: { id: string; label: string }[],
): number[] {
  if (segments.length < 4) return [];
  const starts: number[] = [];
  let from = 0;
  for (let k = 2; k <= segments.length - 2; k++) {
    const left = namedIds(segments, speakers, from, k);
    const right = namedIds(segments, speakers, k, segments.length);
    if (!left.length || !right.length || namesOverlap(left, right)) continue;
    const leftWords = segments.slice(from, k).reduce((n, s) => n + wordCount(s.text), 0);
    const rightWords = segments.slice(k).reduce((n, s) => n + wordCount(s.text), 0);
    if (leftWords < 8 || rightWords < 8) continue;
    starts.push(k);
    from = k;
  }
  return starts;
}

/** Segment indexes where a new part begins, never 0. */
export function detectPartStarts(
  segments: DiarizationSegment[],
  speakers?: { id: string; label: string }[],
): number[] {
  const starts: number[] = [];
  let closed = false;
  let words = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const text = seg.text.trim();
    words += wordCount(text);
    if (i === 0) {
      if (CLOSE.test(text)) closed = true;
      continue;
    }
    const prev = segments[i - 1]!;
    const gap = seg.start - prev.end;
    const opens = OPEN.test(text) || TITLE.test(text);
    const spoken = wordCount(text);
    const shortTail = spoken <= 6 && !opens;
    const afterClose = closed && !shortTail && (opens || gap >= CLOSE_GAP_SEC || spoken >= 4);
    const longGap = gap >= LONG_GAP_SEC && words >= 8;
    if ((afterClose || (opens && closed) || longGap) && words >= 8) {
      const at = Math.round(seg.start * 1000);
      const prevAt = starts.length ? Math.round(segments[starts[starts.length - 1]!]!.start * 1000) : 0;
      if (at - prevAt >= MIN_PIECE_MS) {
        starts.push(i);
        words = wordCount(text);
        closed = !opens && CLOSE.test(text);
        continue;
      }
    }
    if (opens) closed = false;
    else if (CLOSE.test(text)) closed = true;
  }
  for (const cut of detectNameStarts(segments, speakers)) {
    if (starts.some((n) => Math.abs(n - cut) <= 1)) continue;
    const at = Math.round(segments[cut]!.start * 1000);
    const prevAt = starts.length ? Math.round(segments[starts[starts.length - 1]!]!.start * 1000) : 0;
    if (cut > 0 && at - prevAt >= MIN_PIECE_MS) starts.push(cut);
  }
  return [...new Set(starts)].sort((a, b) => a - b);
}

function labelsOf(result: DiarizationResult, ids: string[]): string[] {
  const map = new Map(result.speakers.map((s) => [s.id, s.label]));
  return ids.map((id) => map.get(id) || id);
}

function speakersIn(segments: DiarizationSegment[], startSec: number, endSec: number): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const seg of segments) {
    if (seg.end <= startSec || seg.start >= endSec) continue;
    if (seen.has(seg.speakerId)) continue;
    seen.add(seg.speakerId);
    ids.push(seg.speakerId);
  }
  return ids;
}

/** Build contiguous audio parts from segment starts. The last part runs to the end of the recording. */
export function partsFromStarts(result: DiarizationResult, starts: number[]): DiarizationPart[] {
  const segments = result.segments;
  const durationMs = durationMsOf(result);
  if (!segments.length || durationMs < MIN_PIECE_MS) return [];
  const bounds = [0, ...starts.filter((i) => i > 0 && i < segments.length)];
  const parts: DiarizationPart[] = [];
  for (let p = 0; p < bounds.length; p++) {
    const from = bounds[p]!;
    const next = bounds[p + 1];
    const startMs = p === 0 ? 0 : Math.round(segments[from]!.start * 1000);
    const endMs = next == null ? durationMs : Math.round(segments[next]!.start * 1000);
    if (endMs - startMs < MIN_PIECE_MS) continue;
    const ids = speakersIn(segments, startMs / 1000, endMs / 1000);
    const preview = segments.slice(from, next ?? segments.length).map((s) => s.text.trim()).filter(Boolean).join(" ");
    parts.push({
      index: parts.length,
      fromSegment: from,
      startMs,
      endMs,
      speakerIds: ids,
      speakerLabels: labelsOf(result, ids),
      speakerCount: Math.max(1, ids.length),
      preview,
    });
  }
  return parts;
}

export function splitDiarization(result: DiarizationResult, manualStarts?: number[] | null): DiarizationPart[] {
  const prepared = resultForParts(result);
  const starts = manualStarts ?? detectPartStarts(prepared.segments, prepared.speakers);
  return partsFromStarts(prepared, starts);
}

export type PartCountSplit =
  | { ok: true; starts: number[]; partCount: number }
  | { ok: false; error: string };

/** Cut the diarization into the number of parts the user typed, on turn boundaries. */
export function startsForPartCount(result: DiarizationResult, rawCount: string | number): PartCountSplit {
  const partCount = typeof rawCount === "number" ? rawCount : Number(String(rawCount).trim().replace(",", "."));
  if (!Number.isInteger(partCount) || partCount < 2) {
    return { ok: false, error: "Indiquez au moins 2 parties." };
  }
  const segments = result.segments;
  if (segments.length < partCount) {
    return { ok: false, error: `Pas assez de tours pour ${partCount} parties.` };
  }
  const durationMs = durationMsOf(result);
  if (durationMs / partCount < MIN_PIECE_MS) {
    return { ok: false, error: "Trop de parties : chaque morceau doit durer au moins 0,5 s." };
  }
  const starts: number[] = [];
  for (let part = 1; part < partCount; part++) {
    const target = (durationMs * part) / partCount;
    let best = -1;
    let bestDist = Infinity;
    for (let i = 1; i < segments.length; i++) {
      if (starts.includes(i)) continue;
      const at = Math.round(segments[i]!.start * 1000);
      const prevAt = starts.length ? Math.round(segments[starts[starts.length - 1]!]!.start * 1000) : 0;
      if (at - prevAt < MIN_PIECE_MS) continue;
      if (durationMs - at < MIN_PIECE_MS) continue;
      const dist = Math.abs(at - target);
      if (dist < bestDist) {
        best = i;
        bestDist = dist;
      }
    }
    if (best < 0) {
      return { ok: false, error: `Impossible de placer ${partCount} parties dans cet enregistrement.` };
    }
    starts.push(best);
    starts.sort((a, b) => a - b);
  }
  const parts = partsFromStarts(result, starts);
  if (parts.length !== partCount) {
    return { ok: false, error: `Impossible de placer ${partCount} parties distinctes.` };
  }
  return { ok: true, starts, partCount };
}

export type MarkerStarts =
  | { ok: true; starts: number[] }
  | { ok: false; error: string };

/**
 * An end marker alone ends the current part. The next turn starts the following part.
 * Existing cuts stay, including those already placed after this end.
 */
export function startsFromEndMarker(
  result: DiarizationResult,
  endIndex: number,
  existing: number[] = [],
): MarkerStarts {
  const segments = result.segments;
  if (!Number.isInteger(endIndex)) {
    return { ok: false, error: "Posez un marqueur de fin dans le texte." };
  }
  if (endIndex < 0 || endIndex >= segments.length) {
    return { ok: false, error: "Ce marqueur sort du texte." };
  }
  const after = endIndex + 1 < segments.length ? endIndex + 1 : null;
  if (after == null) {
    return {
      ok: false,
      error: "Ce marqueur de fin est déjà à la fin du texte. Choisissez un tour plus haut.",
    };
  }
  const starts = [...new Set([...existing, after])]
    .filter((n) => n > 0 && n < segments.length)
    .sort((a, b) => a - b);
  if (!starts.includes(after)) {
    return { ok: false, error: "Ce marqueur de fin ne délimite pas une partie distincte." };
  }
  return { ok: true, starts };
}

/** Cuts that keep the span between a start marker and an end marker as one part. */
export function startsFromMarkers(
  result: DiarizationResult,
  startIndex: number,
  endIndex: number,
  existing: number[] = [],
): MarkerStarts {
  const segments = result.segments;
  if (!Number.isInteger(startIndex) || !Number.isInteger(endIndex)) {
    return { ok: false, error: "Posez un marqueur de début et un marqueur de fin dans le texte." };
  }
  if (startIndex < 0 || endIndex < 0 || startIndex >= segments.length || endIndex >= segments.length) {
    return { ok: false, error: "Ces marqueurs sortent du texte." };
  }
  if (endIndex < startIndex) {
    return { ok: false, error: "Le marqueur de fin doit venir après le marqueur de début." };
  }
  const after = endIndex + 1 < segments.length ? endIndex + 1 : null;
  if (startIndex <= 0 && after == null) {
    return { ok: false, error: "Ces marqueurs couvrent tout le texte. Choisissez un début ou une fin plus serrés." };
  }
  const outside = existing.filter((n) => n < startIndex || (after != null && n >= after));
  const starts = [...new Set([...outside, ...(startIndex > 0 ? [startIndex] : []), ...(after != null ? [after] : [])])]
    .filter((n) => n > 0 && n < segments.length)
    .sort((a, b) => a - b);
  if (!starts.length) {
    return { ok: false, error: "Ces marqueurs ne délimitent pas une partie distincte." };
  }
  return { ok: true, starts };
}

/** Why a cut cannot start a new part at this segment. */
export function partCutRefusal(result: DiarizationResult, starts: number[], segmentIndex: number): string | null {
  if (segmentIndex <= 0 || segmentIndex >= result.segments.length) return "Choisissez un tour après le début.";
  if (starts.includes(segmentIndex)) return "Une coupe est déjà placée ici.";
  const parts = partsFromStarts(result, [...starts, segmentIndex].sort((a, b) => a - b));
  if (parts.length < 2) return "Cette coupe est trop près du début ou de la fin.";
  return null;
}

export function humanSpeakerNames(labels: string[]): string[] {
  return labels.filter((label) => !/^locuteur\s+\d+$/i.test(label.trim()) && !/^speaker\s*\d+$/i.test(label.trim()));
}

export function interlocuteurWord(n: number): string {
  return n > 1 ? "interlocuteurs" : "interlocuteur";
}

/** Used by tests: folded markers stay readable. */
export function marksClose(text: string): boolean {
  return CLOSE.test(text) || CLOSE.test(fold(text));
}
