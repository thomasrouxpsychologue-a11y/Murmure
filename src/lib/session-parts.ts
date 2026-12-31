/**
 * Detect several séances, réunions or dipôles inside one diarized text.
 * Display and reporting use the slices; the imported source stays intact.
 */

/** Strip markdown headings / emphasis into plain-ish transcript for search + CR. */
function markdownToPlainTranscript(md: string): string {
  return md
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function countWords(text: string): number {
  return (text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? []).length;
}

export type SessionKindHint = "seance" | "reunion" | "dipole";

export type SessionPart = {
  index: number;
  title: string;
  text: string;
  transcript: string;
  date: string | null;
  kindHint: SessionKindHint | null;
};

export type SessionSplit = {
  parts: SessionPart[];
  multiple: boolean;
};

const MIN_WORDS = 18;
const MIN_TURNS = 2;

const MONTH =
  "janvier|février|fevrier|mars|avril|mai|juin|juillet|août|aout|septembre|octobre|novembre|décembre|decembre";
const WEEKDAY = "lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche";

const H1 = /^#\s+\S/;
const HR = /^(?:[-*_])(?:\s*[-*_]){2,}$/;
const DIARIZATION_H2 =
  /^##\s+(?:diarisation|narration(?:\s+diarisée)?|transcription|retranscription)\b/i;
const FILE_DATE = /^(?:\*\*)?Date(?:\*\*)?\s*:/i;
const FILE_DURATION = /^(?:\*\*)?Durée(?:\*\*)?\s*:/i;
const FILE_SPEAKERS = /^(?:\*\*)?Locuteurs(?:\*\*)?\s*:/i;
const SESSION_HEADING =
  /^(?:#{1,3}\s+)?(?:séance|seance|réunion|reunion|dip[oô]le)\b/i;
const END_MARK =
  /^(?:[-–—*]\s*)?(?:fin\s+(?:de\s+la\s+|de\s+l['’]|du\s+)?(?:séance|seance|réunion|reunion|dip[oô]le|enregistrement)|(?:séance|réunion|dip[oô]le)\s+suivante|nouvelle\s+(?:séance|réunion|dip[oô]le)|début\s+(?:de\s+la\s+)?(?:séance|réunion)\s+(?:suivante|\d))/i;
const ITALIC_DATE = new RegExp(
  `^_(?:${WEEKDAY})\\s+\\d{1,2}(?:er)?\\s+(?:${MONTH})\\s+\\d{4}[^_]*_$`,
  "i",
);
const DATE_LINE = new RegExp(
  `^(?:\\*\\*)?(?:date(?:\\s+d['’]enregistrement)?|le)\\s*(?:\\*\\*)?\\s*:?\\s*.*(?:\\d{1,2}[/.]\\d{1,2}[/.]\\d{2,4}|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}(?:er)?\\s+(?:${MONTH})\\s+\\d{4})`,
  "i",
);
const BARE_DATE = new RegExp(
  `^(?:${WEEKDAY}\\s+)?\\d{1,2}(?:er)?\\s+(?:${MONTH})\\s+\\d{4}(?:\\s+[àa]\\s+\\d{1,2}[:h]\\d{2})?$`,
  "i",
);
const CLOCK = /\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/;

function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function stripMd(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/^_(.+)_$/, "$1")
    .trim();
}

function dateKey(text: string): string | null {
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1]!;
  const num = text.match(/\b(\d{1,2})[/.](\d{1,2})[/.](\d{2,4})\b/);
  if (num) {
    const y = num[3]!.length === 2 ? `20${num[3]}` : num[3]!;
    return `${y}-${num[2]!.padStart(2, "0")}-${num[1]!.padStart(2, "0")}`;
  }
  const long = text.match(
    new RegExp(`\\b(\\d{1,2})(?:er)?\\s+(${MONTH})\\s+(\\d{4})\\b`, "i"),
  );
  if (!long) return null;
  const months: Record<string, string> = {
    janvier: "01",
    fevrier: "02",
    mars: "03",
    avril: "04",
    mai: "05",
    juin: "06",
    juillet: "07",
    aout: "08",
    septembre: "09",
    octobre: "10",
    novembre: "11",
    decembre: "12",
  };
  const m = months[fold(long[2]!)];
  return m ? `${long[3]}-${m}-${long[1]!.padStart(2, "0")}` : null;
}

function kindHintOf(title: string): SessionKindHint | null {
  const k = fold(title);
  if (/\bdipoles?\b/.test(k)) return "dipole";
  if (/\breunions?\b/.test(k)) return "reunion";
  if (/\bseances?\b/.test(k)) return "seance";
  return null;
}

function clockSec(line: string): number | null {
  const m = line.match(CLOCK);
  if (!m) return null;
  const h = m[3] != null ? Number(m[1]) : 0;
  const min = m[3] != null ? Number(m[2]) : Number(m[1]);
  const s = m[3] != null ? Number(m[3]) : Number(m[2]);
  if (![h, min, s].every((n) => Number.isFinite(n))) return null;
  return h * 3600 + min * 60 + s;
}

function nextNonEmpty(lines: string[], from: number): number {
  for (let i = from; i < lines.length; i++) {
    if (lines[i]!.trim()) return i;
  }
  return -1;
}

function isFileHeaderAt(lines: string[], i: number): boolean {
  const plain = stripMd(lines[i]!.trim());
  if (!FILE_DATE.test(plain) && !FILE_DATE.test(lines[i]!.trim())) return false;
  let seenDur = false;
  let seenSpk = false;
  let checked = 0;
  for (let j = i; j < lines.length && checked < 8; j++) {
    const t = lines[j]!.trim();
    if (!t) continue;
    checked++;
    const p = stripMd(t);
    if (FILE_DURATION.test(p) || FILE_DURATION.test(t)) seenDur = true;
    if (FILE_SPEAKERS.test(p) || FILE_SPEAKERS.test(t)) seenSpk = true;
  }
  return seenDur && seenSpk;
}

function isDateMarker(line: string): boolean {
  const t = line.trim();
  if (!t || t.length > 90) return false;
  if (ITALIC_DATE.test(t) || DATE_LINE.test(t) || BARE_DATE.test(stripMd(t))) return true;
  return false;
}

function isSessionTitleLine(line: string): boolean {
  const t = line.trim();
  if (!t || t.length > 80) return false;
  return SESSION_HEADING.test(t) || SESSION_HEADING.test(stripMd(t));
}

const SPEAKER_HEADING = /^#{2,6}\s+(.+)$/;
const SPEAKER_INLINE = /^(?:\*\*)?([^:*]{1,40}?)(?:\*\*)?\s*:/;

function collectSpeakers(text: string): { labels: string[]; turns: number } {
  const labels: string[] = [];
  const seen = new Set<string>();
  let turns = 0;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    if (DIARIZATION_H2.test(t) || FILE_DATE.test(t) || FILE_DURATION.test(t) || FILE_SPEAKERS.test(t)) {
      continue;
    }
    const heading = t.match(SPEAKER_HEADING);
    const inline = heading ? null : t.match(SPEAKER_INLINE);
    const raw = heading?.[1] || inline?.[1];
    if (!raw) continue;
    const label = stripMd(raw);
    if (!label || label.length > 40) continue;
    if (/^(?:date|durée|duree|locuteurs|diarisation)\b/i.test(label)) continue;
    turns++;
    const key = fold(label);
    if (!seen.has(key)) {
      seen.add(key);
      labels.push(key);
    }
  }
  return { labels, turns };
}

function speakerLabels(text: string): string[] {
  return collectSpeakers(text).labels;
}

function substantial(text: string): boolean {
  const { turns } = collectSpeakers(text);
  return countWords(markdownToPlainTranscript(text)) >= MIN_WORDS || turns >= MIN_TURNS;
}

function titleOf(text: string, index: number): string {
  const h1 = text.match(/^#\s+(.+)$/m);
  if (h1?.[1]?.trim()) return stripMd(h1[1]);
  const first = text
    .split("\n")
    .map((l) => stripMd(l.trim()))
    .find((l) => l && !isDateMarker(l) && !/^diarisation\b/i.test(l) && !FILE_DATE.test(l) && !FILE_DURATION.test(l) && !FILE_SPEAKERS.test(l));
  const firstRaw = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  if (
    first &&
    first.length <= 80 &&
    !/[:.!?]$/.test(first) &&
    !SPEAKER_HEADING.test(firstRaw) &&
    !SPEAKER_INLINE.test(first)
  ) {
    return first;
  }
  return `Partie ${index + 1}`;
}

function dateOf(text: string): string | null {
  for (const line of text.split("\n").slice(0, 16)) {
    const t = line.trim();
    if (!t) continue;
    if (!isDateMarker(t) && !FILE_DATE.test(t) && !FILE_DATE.test(stripMd(t))) continue;
    const raw = stripMd(t).replace(/^date\s*:\s*/i, "").trim();
    if (dateKey(raw) || dateKey(t)) return raw;
  }
  return null;
}

function partOf(text: string, index: number): SessionPart {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  const title = titleOf(trimmed, index);
  return {
    index,
    title,
    text: trimmed.endsWith("\n") ? trimmed : `${trimmed}\n`,
    transcript: markdownToPlainTranscript(trimmed),
    date: dateOf(trimmed),
    kindHint: kindHintOf(title) ?? kindHintOf(trimmed.slice(0, 200)),
  };
}

/** Line indexes where a new session begins (never 0). */
function findCuts(src: string): number[] {
  const lines = src.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const cuts = new Set<number>();
  let seenDiarization = false;
  let seenSpeakers = false;
  let currentDate: string | null = null;
  let maxClock = 0;
  let contentWords = 0;
  const firstContent = nextNonEmpty(lines, 0);

  const mark = (i: number) => {
    if (i <= 0 || i >= lines.length) return;
    if (i === firstContent) return;
    cuts.add(i);
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const t = raw.trim();
    if (!t) continue;

    if (HR.test(t) && seenSpeakers && contentWords >= MIN_WORDS) {
      const next = nextNonEmpty(lines, i + 1);
      if (next >= 0) mark(next);
      continue;
    }

    if (END_MARK.test(t) || END_MARK.test(stripMd(t))) {
      const next = nextNonEmpty(lines, i + 1);
      if (next >= 0 && seenSpeakers) mark(next);
      continue;
    }

    if (H1.test(t) && i > firstContent && (seenSpeakers || contentWords >= MIN_WORDS)) {
      mark(i);
      seenDiarization = false;
      seenSpeakers = false;
      currentDate = dateKey(t);
      maxClock = 0;
      contentWords = 0;
      continue;
    }

    if (isFileHeaderAt(lines, i) && i > firstContent && (seenSpeakers || currentDate)) {
      const titleLine = i > 0 && H1.test(lines[i - 1]!.trim()) ? i - 1 : i;
      mark(titleLine);
      seenDiarization = false;
      seenSpeakers = false;
      currentDate = dateKey(t);
      maxClock = 0;
      contentWords = 0;
      continue;
    }

    if (DIARIZATION_H2.test(t)) {
      if (seenDiarization && seenSpeakers) {
        let start = i;
        for (let j = i - 1; j >= 0 && i - j <= 8; j--) {
          const p = lines[j]!.trim();
          if (!p) continue;
          if (H1.test(p) || isSessionTitleLine(p) || isDateMarker(p) || FILE_DATE.test(p)) {
            start = H1.test(p) || isSessionTitleLine(p) ? j : start;
            if (H1.test(p) || isSessionTitleLine(p)) break;
          } else if (!FILE_DURATION.test(p) && !FILE_SPEAKERS.test(p) && !ITALIC_DATE.test(p)) {
            break;
          }
        }
        mark(start);
        seenSpeakers = false;
        maxClock = 0;
        contentWords = 0;
      }
      seenDiarization = true;
      continue;
    }

    if (isSessionTitleLine(t) && i > firstContent && seenSpeakers) {
      mark(i);
      seenSpeakers = false;
      currentDate = dateKey(t) ?? currentDate;
      maxClock = 0;
      contentWords = 0;
      continue;
    }

    if (isDateMarker(t)) {
      const key = dateKey(t);
      if (key && currentDate && key !== currentDate && seenSpeakers) {
        let start = i;
        const prev = i > 0 ? lines[i - 1]!.trim() : "";
        if (H1.test(prev) || isSessionTitleLine(prev)) start = i - 1;
        mark(start);
        seenSpeakers = false;
        maxClock = 0;
        contentWords = 0;
      }
      if (key) currentDate = key;
      continue;
    }

    const clock = clockSec(t);
    if (clock != null) {
      if (maxClock >= 180 && clock + 60 < maxClock && clock <= 120 && seenSpeakers) {
        mark(i);
        seenSpeakers = false;
        maxClock = clock;
        contentWords = 0;
        currentDate = currentDate;
        continue;
      }
      maxClock = Math.max(maxClock, clock);
    }

    if (/^#{2,6}\s+/.test(t) || /[:：]/.test(t) || t.length > 40) {
      contentWords += t.split(/\s+/).length;
    }
    if (/^#{2,6}\s+/.test(t) || /^[^:]{1,40}\s*:/.test(t) || /^\[/.test(t)) {
      seenSpeakers = true;
    }
  }

  const ordered = [...cuts].sort((a, b) => a - b);
  const collapsed: number[] = [];
  for (const cut of ordered) {
    const prev = collapsed[collapsed.length - 1];
    if (prev != null && cut - prev <= 10) continue;
    collapsed.push(cut);
  }
  const kept: number[] = [];
  let start = 0;
  for (let i = 0; i < collapsed.length; i++) {
    const cut = collapsed[i]!;
    const end = collapsed[i + 1] ?? lines.length;
    const left = lines.slice(start, cut).join("\n");
    const right = lines.slice(cut, end).join("\n");
    if (substantial(left) && substantial(right)) {
      kept.push(cut);
      start = cut;
    }
  }

  // Speaker turnover fallback when no strong cut was kept.
  if (!kept.length) {
    const labels = speakerLabels(src);
    if (labels.length >= 4) {
      const turnAt: number[] = [];
      for (let i = 0; i < lines.length; i++) {
        const t = lines[i]!.trim();
        if (!t) continue;
        const heading = t.match(/^#{2,6}\s+(.+)$/);
        const inline = t.match(/^([^:]{1,40})\s*:/);
        const label = heading?.[1] || inline?.[1];
        if (label && labels.includes(fold(stripMd(label)))) {
          turnAt.push(i);
        }
      }
      if (turnAt.length >= 8) {
        for (let k = 4; k <= turnAt.length - 4; k++) {
          const left = lines.slice(0, turnAt[k]).join("\n");
          const right = lines.slice(turnAt[k]).join("\n");
          const a = new Set(speakerLabels(left));
          const b = new Set(speakerLabels(right));
          if (!a.size || !b.size) continue;
          let overlap = 0;
          for (const x of a) if (b.has(x)) overlap++;
          const nearBreak = lines
            .slice(Math.max(0, turnAt[k]! - 3), turnAt[k]!)
            .some((l) => !l.trim() || HR.test(l.trim()) || isSessionTitleLine(l) || H1.test(l.trim()));
          if (overlap === 0 && nearBreak && substantial(left) && substantial(right)) {
            kept.push(turnAt[k]!);
            break;
          }
        }
      }
    }
  }

  return kept;
}

export function splitSessions(src: string): SessionSplit {
  const text = src.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!text) {
    const empty = partOf("", 0);
    return { parts: [empty], multiple: false };
  }
  const lines = text.split("\n");
  const cuts = findCuts(text);
  if (!cuts.length) {
    return { parts: [partOf(text, 0)], multiple: false };
  }
  const bounds = [0, ...cuts, lines.length];
  const parts: SessionPart[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const slice = lines.slice(bounds[i], bounds[i + 1]).join("\n").trim();
    if (!slice) continue;
    if (parts.length && !substantial(slice)) {
      const prev = parts[parts.length - 1]!;
      parts[parts.length - 1] = partOf(`${prev.text.trim()}\n\n${slice}`, prev.index);
      continue;
    }
    parts.push(partOf(slice, parts.length));
  }
  if (parts.length < 2) return { parts: [partOf(text, 0)], multiple: false };
  return { parts: parts.map((p, i) => ({ ...p, index: i })), multiple: true };
}

export function sourceForSplit(opts: {
  diarizationMd?: string | null;
  transcript: string;
}): string {
  return opts.diarizationMd?.trim() || opts.transcript;
}
