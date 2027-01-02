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
  /** Line indexes where each following part begins (never 0). */
  cuts: number[];
};

export type NarrationPoint = {
  line: number;
  time: string | null;
  seconds: number | null;
  speaker: string | null;
  preview: string;
};

export type CutLookup =
  | { ok: true; line: number; matches: number }
  | { ok: false; error: string };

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
/** Closing of a séance, réunion or dipôle, read from the spoken text. */
const CLOSE_PHRASE =
  /(?:à\s+la\s+semaine\s+prochaine|à\s+la\s+prochaine(?:\s+(?:séance|réunion|fois))?|à\s+bientôt|au\s+revoir|bonne\s+(?:soirée|journée|continuation)|on\s+s['’]arr[eê]te\s+l[àa]|c['’]est\s+tout\s+pour\s+aujourd['’]hui|merci\s+(?:d['’][eê]tre\s+venu(?:e)?s?|à\s+tous)|on\s+se\s+revoit|s[ée]ance\s+termin[ée]e|fin\s+pour\s+aujourd['’]hui|(?:la\s+)?r[ée]union\s+est\s+termin[ée]e)/i;
/** Opening of the next encounter, after a close or a previous start. */
const OPEN_PHRASE =
  /(?:^|[^\p{L}])(?:bonjour|bonsoir|rebonjour|comment\s+allez-vous|comment\s+ça\s+va|comment\s+s['’]est\s+pass[ée]e|on\s+ouvre\s+(?:la\s+|cette\s+)?(?:s[ée]ance|r[ée]union|dip[oô]le)|on\s+reprend\s+aujourd['’]hui)/iu;
/** Greeting that can begin a séance, réunion or dipôle. */
const START_KEYWORD =
  /(?:^|[^\p{L}])(?:bonjour|bonsoir|rebonjour)\b/iu;
const START_AT =
  /(?:bonjour|bonsoir|rebonjour)\b/iu;
/** Spoken ending used to split sessions, including inside a turn. */
const END_KEYWORD =
  /(?:au\s+revoir|à\s+bientôt|a\s+bientot|bonne\s+(?:journée|journee|soirée|soiree|continuation))/iu;
const SESSION_OPEN =
  /\bon\s+ouvre\s+(?:la\s+|cette\s+)?(?:s[ée]ance|r[ée]union|dip[oô]le)\b/i;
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

function spokenBody(line: string): string {
  const t = stripMd(line.trim());
  const inline = t.match(/^(?:\*\*)?([^:*]{1,40}?)(?:\*\*)?\s*:\s*(.*)$/);
  if (inline && speakerOnLine(line)) return inline[2] ?? "";
  return t;
}

function startsWithKeyword(text: string): boolean {
  const plain = fold(spokenBody(text) || text);
  return /^(?:bonjour|bonsoir|rebonjour)\b/.test(plain);
}

function hasEndKeyword(text: string): boolean {
  return END_KEYWORD.test(text) || END_KEYWORD.test(fold(text)) || CLOSE_PHRASE.test(text);
}

function hasStartKeyword(text: string): boolean {
  return START_KEYWORD.test(text) || START_AT.test(fold(text));
}

/** Index where a new session begins inside one spoken turn, or -1. */
function keywordBreakAt(text: string): number {
  const raw = text.trim();
  if (!raw) return -1;
  const endMatch = raw.match(END_KEYWORD);
  if (!endMatch || endMatch.index == null) return -1;
  const endAt = endMatch.index;
  const afterEnd = raw.slice(endAt + endMatch[0].length);
  const startMatch = afterEnd.match(START_AT);
  if (startMatch?.index != null && startMatch.index >= 0) {
    const at = endAt + endMatch[0].length + startMatch.index;
    if (at > 0 && at < raw.length && raw.slice(0, at).trim()) return at;
  }
  const sentence = afterEnd.match(/[.!?…]["»”’)\]]*\s+(?=\S)/);
  if (sentence?.index != null) {
    const at = endAt + endMatch[0].length + sentence.index + sentence[0].length;
    if (at > 0 && at < raw.length && raw.slice(at).trim()) return at;
  }
  return -1;
}

function splitSpokenLine(line: string): string[] {
  const speaker = speakerOnLine(line);
  const body = speaker ? spokenBody(line) : stripMd(line.trim());
  if (!body || (!speaker && !hasEndKeyword(body) && !hasStartKeyword(body))) return [line];
  const at = keywordBreakAt(body);
  if (at <= 0) return [line];
  const left = body.slice(0, at).trim();
  const right = body.slice(at).trim();
  if (!left || !right) return [line];
  if (speaker && /^(?:\*\*)?[^:*]{1,40}?(?:\*\*)?\s*:/.test(line.trim()) && !/^#{2,6}\s+/.test(line.trim())) {
    return [`${speaker} : ${left}`, `${speaker} : ${right}`];
  }
  return [left, right];
}

/**
 * Put a mid-turn ending or a following greeting on its own turn,
 * so a cut can fall between the two sessions. The words stay the same.
 */
export function prepareKeywordSource(src: string): string {
  const text = normalizeSessionSource(src);
  if (!text) return "";
  const lines = text.split("\n");
  const out: string[] = [];
  let speaker: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const heading = speakerOnLine(raw);
    if (heading && /^#{2,6}\s+/.test(raw.trim())) {
      speaker = heading;
      out.push(raw);
      continue;
    }
    const inlineSpeaker = heading && !/^#{2,6}\s+/.test(raw.trim()) ? heading : null;
    const who: string | null = inlineSpeaker ?? speaker;
    const pieces = who || hasEndKeyword(raw) ? splitSpokenLine(raw) : [raw];
    if (pieces.length === 1) {
      out.push(raw);
      continue;
    }
    out.push(pieces[0]!);
    for (let p = 1; p < pieces.length; p++) {
      if (out[out.length - 1]?.trim()) out.push("");
      if (who) {
        out.push(`### ${who}`);
        out.push("");
      }
      out.push(pieces[p]!);
    }
    speaker = who;
  }
  return out.join("\n").trim();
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

function isGenericSpeaker(label: string): boolean {
  const k = fold(label);
  return /^(?:locuteur|speaker|intervenant|voix)\s*\d+$/.test(k) || k === "inconnu" || k === "unknown";
}

function nameTokens(label: string): string[] {
  return fold(label)
    .split(/[\s'-]+/)
    .filter((t) => t.length >= 2 && !/^(?:dr|pr|m|mme|mlle|me|monsieur|madame)$/.test(t));
}

/** Same person when the full name matches, or when a first name is shared. */
function samePerson(a: string, b: string): boolean {
  const left = fold(a);
  const right = fold(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const A = new Set(nameTokens(a));
  return nameTokens(b).some((t) => A.has(t));
}

function namedSpeakers(labels: string[]): string[] {
  const out: string[] = [];
  for (const label of labels) {
    if (!label || isGenericSpeaker(label)) continue;
    if (out.some((seen) => samePerson(seen, label))) continue;
    out.push(label);
  }
  return out;
}

function namesOverlap(a: string[], b: string[]): boolean {
  return a.some((x) => b.some((y) => samePerson(x, y)));
}

type SpeakerTurn = { line: number; speaker: string };

/** Speaker of a turn. Section titles such as « ## Budget » are not people. */
function turnSpeaker(line: string): string | null {
  const t = line.trim();
  if (/^##\s+/.test(t) && !/^###\s+/.test(t)) return null;
  if (FILE_DATE.test(t) || FILE_DURATION.test(t) || FILE_SPEAKERS.test(t) || DIARIZATION_H2.test(t)) return null;
  return speakerOnLine(line);
}

function speakerTurns(lines: string[]): SpeakerTurn[] {
  const turns: SpeakerTurn[] = [];
  for (let i = 0; i < lines.length; i++) {
    const speaker = turnSpeaker(lines[i]!);
    if (!speaker) continue;
    turns.push({ line: turnStartAt(lines, i), speaker });
  }
  return turns;
}

/** Move a name cut back over the title, date and header of the next session. */
function snapNameCut(lines: string[], cut: number): number {
  let start = cut;
  for (let j = cut - 1; j >= 0 && cut - j <= 12; j--) {
    const raw = lines[j]!.trim();
    if (!raw) continue;
    const plain = stripMd(raw);
    if (
      H1.test(raw) ||
      isSessionTitleLine(raw) ||
      isDateMarker(raw) ||
      FILE_DATE.test(raw) ||
      FILE_DATE.test(plain) ||
      FILE_DURATION.test(raw) ||
      FILE_DURATION.test(plain) ||
      FILE_SPEAKERS.test(raw) ||
      FILE_SPEAKERS.test(plain) ||
      DIARIZATION_H2.test(raw) ||
      HR.test(raw) ||
      /^diarisation\b/i.test(plain)
    ) {
      start = j;
      continue;
    }
    break;
  }
  return start;
}

/**
 * A later stretch whose named people share no name or first name with the
 * stretch before it starts another session.
 */
function findNameCuts(lines: string[]): number[] {
  const turns = speakerTurns(lines);
  if (turns.length < 4) return [];
  const rightNamesAt: string[][] = Array.from({ length: turns.length }, () => []);
  let rightAcc: string[] = [];
  for (let i = turns.length - 1; i >= 0; i--) {
    rightAcc = namedSpeakers([turns[i]!.speaker, ...rightAcc]);
    rightNamesAt[i] = rightAcc;
  }
  const cuts: number[] = [];
  let from = 0;
  let leftNames: string[] = [];
  let leftBuilt = 0;
  for (let k = 2; k <= turns.length - 2; k++) {
    while (leftBuilt < k) {
      leftNames = namedSpeakers([...leftNames, turns[leftBuilt]!.speaker]);
      leftBuilt++;
    }
    const rightNames = rightNamesAt[k] ?? [];
    if (!leftNames.length || !rightNames.length) continue;
    if (namesOverlap(leftNames, rightNames)) continue;
    const at = snapNameCut(lines, turns[k]!.line);
    const left = lines.slice(from === 0 ? 0 : turns[from]!.line, at).join("\n");
    const right = lines.slice(at).join("\n");
    if (!substantial(left) || !substantial(right)) continue;
    cuts.push(at);
    from = k;
    leftNames = [];
    leftBuilt = k;
  }
  return cuts;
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

function shortClosingTail(text: string): boolean {
  return countWords(spokenBody(text) || text) <= 6 && !startsWithKeyword(text);
}

/**
 * Cuts from start and end keywords, including a greeting or a goodbye
 * that sits in the middle of a turn. A second “on ouvre” still cuts.
 */
function findContentCuts(lines: string[]): number[] {
  const cuts: number[] = [];
  let seenClose = false;
  let seenOpen = false;
  let words = 0;
  let turns = 0;

  const leftReady = () => words >= MIN_WORDS || turns >= MIN_TURNS;

  const cutHere = (i: number) => {
    const start = turnStartAt(lines, i);
    if (start > 0) cuts.push(start);
    seenClose = false;
    seenOpen = startsWithKeyword(lines[i]!) || OPEN_PHRASE.test(stripMd(lines[i]!.trim()));
    words = countWords(spokenBody(lines[i]!) || stripMd(lines[i]!.trim()));
    turns = speakerOnLine(lines[i]!) ? 1 : 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const t = raw.trim();
    if (!t) continue;
    const plain = stripMd(t);
    const speaker = speakerOnLine(raw);
    if (speaker) turns++;
    if (!speaker && !DIARIZATION_H2.test(t) && !FILE_DATE.test(plain) && !FILE_DURATION.test(plain) && !FILE_SPEAKERS.test(plain)) {
      words += countWords(plain);
    }

    if (SESSION_OPEN.test(plain) && seenOpen && leftReady()) {
      cutHere(i);
      continue;
    }
    if (SESSION_OPEN.test(plain) || OPEN_PHRASE.test(plain) || startsWithKeyword(plain)) seenOpen = true;

    if (seenClose && leftReady()) {
      const speech = spokenBody(raw) || plain;
      const closingOnly = hasEndKeyword(speech) && !startsWithKeyword(speech);
      if (!closingOnly && !shortClosingTail(raw) && (speaker || startsWithKeyword(speech) || countWords(speech) >= 4)) {
        cutHere(i);
        if (hasEndKeyword(speech)) seenClose = true;
        continue;
      }
    }

    if ((hasEndKeyword(plain) || CLOSE_PHRASE.test(plain)) && leftReady()) {
      seenClose = true;
    }
  }
  return cuts;
}

function keepSubstantialCuts(lines: string[], rawCuts: number[], minGap = 10): number[] {
  const ordered = [...new Set(rawCuts.filter((n) => n > 0 && n < lines.length))].sort((a, b) => a - b);
  const collapsed: number[] = [];
  for (const cut of ordered) {
    const prev = collapsed[collapsed.length - 1];
    if (prev != null && cut - prev <= minGap) continue;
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
  return kept;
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

  const kept = keepSubstantialCuts(lines, [...cuts]);

  // Start and end keywords, including a goodbye or a greeting inside a turn.
  for (const cut of keepSubstantialCuts(lines, findContentCuts(lines), 2)) {
    if (kept.some((n) => Math.abs(n - cut) <= 2)) continue;
    kept.push(cut);
  }
  kept.sort((a, b) => a - b);

  // Named people: a change of names or first names can separate two sessions.
  for (const cut of keepSubstantialCuts(lines, findNameCuts(lines), 2)) {
    if (kept.some((n) => Math.abs(n - cut) <= 2)) continue;
    const prevTurn = [...speakerTurns(lines)].reverse().find((t) => t.line < cut);
    if (prevTurn && kept.some((n) => n > prevTurn.line && n <= cut)) continue;
    kept.push(cut);
  }
  kept.sort((a, b) => a - b);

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

export function normalizeSessionSource(src: string): string {
  return src.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
}

let splitSourceIn = "";
let splitSourceOut = "";

/** Source used for automatic cuts, manual cuts and the displayed parts. */
export function sessionSplitSource(src: string): string {
  if (src === splitSourceIn) return splitSourceOut;
  splitSourceIn = src;
  splitSourceOut = prepareKeywordSource(src);
  return splitSourceOut;
}

export function autoCutLines(src: string): number[] {
  const text = sessionSplitSource(src);
  if (!text) return [];
  return splitSessions(text).cuts;
}

export type AutoCutProposal = {
  cuts: number[];
  partCount: number;
  multiple: boolean;
  message: string;
};

/** Read the diarized text and say whether it holds one part or several. */
export function autoCutProposal(src: string): AutoCutProposal {
  const split = splitSessions(sessionSplitSource(src));
  if (!split.multiple) {
    return {
      cuts: [],
      partCount: 1,
      multiple: false,
      message: "Ce texte forme une seule partie. Aucune coupe automatique d’après le texte.",
    };
  }
  const n = split.parts.length;
  return {
    cuts: split.cuts,
    partCount: n,
    multiple: true,
    message: `${n} parties trouvées d’après le texte. Les coupes restent modifiables.`,
  };
}

function uniqueCuts(cuts: number[], lineCount: number): number[] {
  return [...new Set(cuts.filter((n) => Number.isInteger(n) && n > 0 && n < lineCount))].sort(
    (a, b) => a - b,
  );
}

/** Split at the given line cuts. Manual cuts keep short slices; the source stays intact. */
export function partsFromCutLines(src: string, cutLines: number[]): SessionPart[] {
  const text = sessionSplitSource(src);
  if (!text) return [partOf("", 0)];
  const lines = text.split("\n");
  const cuts = uniqueCuts(cutLines, lines.length);
  if (!cuts.length) return [partOf(text, 0)];
  const bounds = [0, ...cuts, lines.length];
  const parts: SessionPart[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const slice = lines.slice(bounds[i], bounds[i + 1]).join("\n").trim();
    if (!slice) continue;
    parts.push(partOf(slice, parts.length));
  }
  return parts.length ? parts.map((p, i) => ({ ...p, index: i })) : [partOf(text, 0)];
}

export type PartCountLookup =
  | { ok: true; cuts: number[]; partCount: number }
  | { ok: false; error: string };

function wordsBetween(lines: string[], from: number, to: number): number {
  return countWords(lines.slice(from, to).join("\n"));
}

/** Place cuts so the diarization splits into the number of parts the user typed. */
export function cutsForPartCount(src: string, rawCount: string | number): PartCountLookup {
  const partCount = typeof rawCount === "number" ? rawCount : Number(String(rawCount).trim().replace(",", "."));
  if (!Number.isInteger(partCount) || partCount < 2) {
    return { ok: false, error: "Indiquez au moins 2 parties." };
  }
  if (partCount > 40) {
    return { ok: false, error: "Indiquez au plus 40 parties." };
  }
  const text = sessionSplitSource(src);
  if (!text) return { ok: false, error: "Aucun texte à découper." };
  const lines = text.split("\n");
  const points = listNarrationPoints(text).filter((p) => p.line > 0 && p.line < lines.length);
  if (points.length < partCount - 1) {
    return {
      ok: false,
      error: `Pas assez de tours pour ${partCount} parties. Coupez à un passage, ou indiquez moins de parties.`,
    };
  }
  const weights = points.map((point, i) => {
    const end = points[i + 1]?.line ?? lines.length;
    return Math.max(1, wordsBetween(lines, point.line, end));
  });
  const total = weights.reduce((sum, n) => sum + n, 0);
  const cuts: number[] = [];
  for (let part = 1; part < partCount; part++) {
    const target = (total * part) / partCount;
    let acc = 0;
    let chosen = points[Math.min(points.length - 1, part)]!;
    for (let i = 0; i < points.length; i++) {
      acc += weights[i]!;
      if (acc >= target) {
        chosen = points[Math.min(points.length - 1, i + 1)] ?? points[i]!;
        break;
      }
    }
    if (chosen.line > 0 && !cuts.includes(chosen.line)) cuts.push(chosen.line);
  }
  const unique = uniqueCuts(cuts, lines.length);
  if (unique.length !== partCount - 1) {
    return { ok: false, error: `Impossible de placer ${partCount} parties distinctes dans ce texte.` };
  }
  return { ok: true, cuts: unique, partCount };
}

export type MarkerLookup =
  | { ok: true; cuts: number[]; startLine: number; endLine: number; endCut: number | null }
  | { ok: false; error: string };

function nextTurnAfter(src: string, endLine: number, lineCount: number): number | null {
  const later = listNarrationPoints(src).find((p) => p.line > endLine);
  if (later && later.line > 0 && later.line < lineCount) return later.line;
  return null;
}

/**
 * An end marker alone ends the current part. The following turn starts the next part.
 * Existing cuts after that point stay; cuts inside the ended part stay too, except the new cut.
 */
export function cutsFromEndMarker(
  src: string,
  endLine: number,
  existing: number[] = [],
): MarkerLookup {
  const text = sessionSplitSource(src);
  if (!text) return { ok: false, error: "Aucun texte à découper." };
  const lines = text.split("\n");
  if (!Number.isInteger(endLine)) {
    return { ok: false, error: "Posez un marqueur de fin dans le texte." };
  }
  if (endLine < 0 || endLine >= lines.length) {
    return { ok: false, error: "Ce marqueur sort du texte." };
  }
  const endTurn = endLine > 0 ? turnStartAt(lines, endLine) : 0;
  const endCut = nextTurnAfter(text, endTurn, lines.length);
  if (endCut == null) {
    return {
      ok: false,
      error: "Ce marqueur de fin est déjà à la fin du texte. Choisissez un passage plus haut.",
    };
  }
  const added = uniqueCuts([...existing, endCut], lines.length);
  const parts = partsFromCutLines(text, added);
  if (parts.length < 2) {
    return { ok: false, error: "Ce marqueur de fin ne délimite pas une partie distincte." };
  }
  const currentStart = [...added.filter((n) => n <= endTurn)].pop() ?? 0;
  const marked = parts.find((_, index) => {
    const from = index === 0 ? 0 : added[index - 1]!;
    const to = added[index] ?? lines.length;
    return from === currentStart && to === endCut;
  });
  if (!marked) {
    return { ok: false, error: "Ce marqueur de fin ne délimite pas une partie distincte." };
  }
  return { ok: true, cuts: added, startLine: currentStart, endLine: endTurn, endCut };
}

/** Cuts that keep only the span between a start marker and an end marker as one part. */
export function cutsFromMarkers(
  src: string,
  startLine: number,
  endLine: number,
  existing: number[] = [],
): MarkerLookup {
  const text = sessionSplitSource(src);
  if (!text) return { ok: false, error: "Aucun texte à découper." };
  const lines = text.split("\n");
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) {
    return { ok: false, error: "Posez un marqueur de début et un marqueur de fin dans le texte." };
  }
  if (startLine < 0 || endLine < 0 || startLine >= lines.length || endLine >= lines.length) {
    return { ok: false, error: "Ces marqueurs sortent du texte." };
  }
  if (endLine < startLine) {
    return { ok: false, error: "Le marqueur de fin doit venir après le marqueur de début." };
  }
  const startCut = startLine > 0 ? turnStartAt(lines, startLine) : 0;
  const endTurn = endLine > 0 ? turnStartAt(lines, endLine) : 0;
  const endCut = nextTurnAfter(text, endTurn, lines.length);
  if (startCut <= 0 && endCut == null) {
    return { ok: false, error: "Ces marqueurs couvrent tout le texte. Choisissez un début ou une fin plus serrés." };
  }
  const outside = existing.filter((n) => n < startCut || (endCut != null && n >= endCut));
  const added = uniqueCuts(
    [...outside, ...(startCut > 0 ? [startCut] : []), ...(endCut != null ? [endCut] : [])],
    lines.length,
  );
  if (added.length < 1) {
    return { ok: false, error: "Ces marqueurs ne délimitent pas une partie distincte." };
  }
  const parts = partsFromCutLines(text, added);
  const marked = parts.find((part, index) => {
    const from = index === 0 ? 0 : added[index - 1]!;
    const to = added[index] ?? lines.length;
    return from === startCut && (endCut == null || to === endCut);
  });
  if (!marked) {
    return { ok: false, error: "Ces marqueurs ne délimitent pas une partie distincte." };
  }
  return { ok: true, cuts: added, startLine: startCut, endLine: endTurn, endCut };
}

export function insertCutLine(cuts: number[], line: number, lineCount: number): number[] | null {
  if (!Number.isInteger(line) || line <= 0 || line >= lineCount) return null;
  if (cuts.includes(line)) return null;
  return uniqueCuts([...cuts, line], lineCount);
}

export function removeCutLine(cuts: number[], line: number): number[] {
  return cuts.filter((n) => n !== line);
}

/** Move one cut to another line. The other cuts stay where they are. */
export function moveCutLine(cuts: number[], from: number, to: number, lineCount: number): number[] | null {
  if (!cuts.includes(from) || from === to) return null;
  const without = removeCutLine(cuts, from);
  return insertCutLine(without, to, lineCount);
}

export function parseClockInput(raw: string): number | null {
  const t = raw.trim().toLowerCase().replace(/h/g, ":").replace(/\s+/g, "");
  if (!t) return null;
  const hms = t.match(/^(\d{1,2}):(\d{1,2}):(\d{1,2})$/);
  if (hms) {
    const h = Number(hms[1]);
    const m = Number(hms[2]);
    const s = Number(hms[3]);
    if (m > 59 || s > 59) return null;
    return h * 3600 + m * 60 + s;
  }
  const ms = t.match(/^(\d{1,3}):(\d{1,2})$/);
  if (ms) {
    const m = Number(ms[1]);
    const s = Number(ms[2]);
    if (s > 59) return null;
    return m * 60 + s;
  }
  return null;
}

function formatClockLabel(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function clocksOnLine(line: string): number[] {
  const out: number[] = [];
  const re = /\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    const h = m[3] != null ? Number(m[1]) : 0;
    const min = m[3] != null ? Number(m[2]) : Number(m[1]);
    const s = m[3] != null ? Number(m[3]) : Number(m[2]);
    if (min > 59 || s > 59) continue;
    out.push(h * 3600 + min * 60 + s);
  }
  return out;
}

function speakerOnLine(line: string): string | null {
  const t = line.trim();
  if (/^\[?\d{1,2}:\d{2}/.test(t) || /^\(\s*\d{1,2}:\d{2}/.test(t)) return null;
  const heading = t.match(/^#{2,6}\s+(.+)$/);
  if (heading) {
    const label = stripMd(heading[1]!).replace(/\s+\d{1,2}:\d{2}(?::\d{2})?.*$/, "").trim();
    if (label && label.length <= 40 && !DIARIZATION_H2.test(t)) return label;
  }
  const inline = t.match(/^(?:\*\*)?([^:*]{1,40}?)(?:\*\*)?\s*:/);
  if (inline) {
    const label = stripMd(inline[1]!);
    if (
      label &&
      !/^\[?\d/.test(label) &&
      !/^(?:date|durée|duree|locuteurs|diarisation)\b/i.test(label)
    ) {
      return label;
    }
  }
  return null;
}

function headingTurnsIn(lines: string[]): boolean {
  return lines.some((line) => /^#{2,6}\s+/.test(line.trim()) && Boolean(speakerOnLine(line)));
}

function previewOf(lines: string[], from: number, headingTurns = headingTurnsIn(lines)): string {
  return turnTextOf(lines, from, headingTurns).replace(/\s+/g, " ").trim();
}

/** Spoken text of one turn, from its first line to the next turn. */
function turnTextOf(lines: string[], from: number, headingTurns: boolean): string {
  const bits: string[] = [];
  for (let i = from; i < lines.length; i++) {
    const raw = lines[i]!;
    const t = stripMd(raw.trim());
    if (!t) continue;
    if (i > from) {
      const heading = /^#{2,6}\s+/.test(raw.trim());
      if (headingTurns ? heading && speakerOnLine(raw) : Boolean(speakerOnLine(raw))) break;
      if (headingTurns && speakerOnLine(raw) && heading) break;
    }
    bits.push(t);
  }
  return bits.join(" ").replace(/\s+/g, " ").trim();
}

/** Full text of the turn that starts at this line. */
export function turnFullText(src: string, line: number): string {
  const text = sessionSplitSource(src);
  if (!text) return "";
  const lines = text.split("\n");
  const points = listNarrationPoints(src);
  const index = points.findIndex((point) => point.line === line);
  const end = index >= 0 ? (points[index + 1]?.line ?? lines.length) : lines.length;
  return lines.slice(Math.max(0, line), end).join("\n").trim();
}

function turnStartAt(lines: string[], i: number): number {
  let start = i;
  while (start > 0 && !lines[start]!.trim()) start--;
  for (let j = start; j >= 0 && start - j <= 3; j--) {
    if (speakerOnLine(lines[j]!) || clocksOnLine(lines[j]!).length) {
      start = j;
      if (speakerOnLine(lines[j]!)) break;
    } else if (lines[j]!.trim() && j < start) {
      break;
    }
  }
  return start;
}

export function listNarrationPoints(src: string): NarrationPoint[] {
  const text = sessionSplitSource(src);
  if (!text) return [];
  const lines = text.split("\n");
  const points: NarrationPoint[] = [];
  const seen = new Set<number>();
  const headingTurns = headingTurnsIn(lines);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (!raw.trim()) continue;
    const speaker = speakerOnLine(raw);
    const heading = /^#{2,6}\s+/.test(raw.trim());
    const clocks = clocksOnLine(raw);
    const timed =
      clocks.length > 0 &&
      (/[\[(]\s*\d{1,2}:\d{2}/.test(raw) ||
        /^\s*\d{1,2}:\d{2}/.test(raw.trim()) ||
        /-->/.test(raw) ||
        Boolean(speaker));
    if (headingTurns && speaker && !heading && !timed) continue;
    if (!speaker && !timed) continue;
    const line = turnStartAt(lines, i);
    if (line < 0) continue;
    const seconds = clocks[0] ?? clocksOnLine(lines[line]!)[0] ?? null;
    if (seen.has(line)) {
      const existing = points.find((p) => p.line === line);
      if (existing && existing.seconds == null && seconds != null) {
        existing.seconds = seconds;
        existing.time = formatClockLabel(seconds);
      }
      if (existing && !existing.speaker && speaker) existing.speaker = speaker;
      continue;
    }
    seen.add(line);
    points.push({
      line,
      time: seconds != null ? formatClockLabel(seconds) : null,
      seconds,
      speaker: speaker ?? speakerOnLine(lines[line]!),
      preview: previewOf(lines, line, headingTurns),
    });
  }
  return points;
}

export function findCutByClock(src: string, rawClock: string): CutLookup {
  const seconds = parseClockInput(rawClock);
  if (seconds == null) {
    return { ok: false, error: "Indiquez un horodatage comme 12:30 ou 1:05:00." };
  }
  const text = sessionSplitSource(src);
  const lines = text.split("\n");
  const timedPoints = listNarrationPoints(text).filter((p) => p.seconds != null);
  const firstClock = (() => {
    for (const line of lines) {
      const clocks = clocksOnLine(line);
      if (clocks.length) return clocks[0]!;
    }
    return null;
  })();
  if (!timedPoints.length && firstClock == null) {
    return {
      ok: false,
      error: "Aucun horodatage dans cette diarisation. Coupez à un passage ou à un point du texte.",
    };
  }
  if (firstClock != null && seconds <= firstClock) {
    return { ok: false, error: "Cet instant est déjà au début. Choisissez un horodatage plus loin." };
  }
  const exact = timedPoints.filter((p) => p.seconds === seconds);
  const after = timedPoints.find((p) => (p.seconds ?? 0) >= seconds);
  const hit = exact[0] ?? after;
  if (!hit || hit.line <= 0) {
    return { ok: false, error: "Aucun passage à cet horodatage. Essayez un autre temps ou un passage." };
  }
  if (hit.line >= lines.length) {
    return { ok: false, error: "Cet horodatage est déjà à la fin du texte." };
  }
  return { ok: true, line: hit.line, matches: exact.length || 1 };
}

export function findCutByPassage(src: string, passage: string): CutLookup {
  const needle = fold(passage);
  if (needle.length < 3) {
    return { ok: false, error: "Indiquez au moins quelques mots du passage." };
  }
  const text = sessionSplitSource(src);
  const lines = text.split("\n");
  const hits: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (fold(lines[i]!).includes(needle)) hits.push(i);
  }
  if (!hits.length) {
    const joined = fold(text.replace(/\n+/g, " "));
    if (!joined.includes(needle)) {
      return { ok: false, error: "Passage introuvable dans la diarisation." };
    }
    let acc = "";
    for (let i = 0; i < lines.length; i++) {
      acc = `${acc} ${fold(lines[i]!)}`.trim();
      if (acc.includes(needle)) {
        hits.push(i);
        break;
      }
    }
  }
  if (!hits.length) return { ok: false, error: "Passage introuvable dans la diarisation." };
  const line = hits[0]!;
  if (line <= 0) {
    return { ok: false, error: "Ce passage est déjà au début. Choisissez un passage plus loin." };
  }
  return { ok: true, line, matches: hits.length };
}

export function splitSessions(src: string): SessionSplit {
  const text = sessionSplitSource(src);
  if (!text) {
    const empty = partOf("", 0);
    return { parts: [empty], multiple: false, cuts: [] };
  }
  const lines = text.split("\n");
  const cuts = findCuts(text);
  if (!cuts.length) {
    return { parts: [partOf(text, 0)], multiple: false, cuts: [] };
  }
  const bounds = [0, ...cuts, lines.length];
  const parts: SessionPart[] = [];
  const keptCuts: number[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const slice = lines.slice(bounds[i], bounds[i + 1]).join("\n").trim();
    if (!slice) continue;
    if (parts.length && !substantial(slice)) {
      const prev = parts[parts.length - 1]!;
      parts[parts.length - 1] = partOf(`${prev.text.trim()}\n\n${slice}`, prev.index);
      continue;
    }
    if (parts.length) keptCuts.push(bounds[i]!);
    parts.push(partOf(slice, parts.length));
  }
  if (parts.length < 2) return { parts: [partOf(text, 0)], multiple: false, cuts: [] };
  return {
    parts: parts.map((p, i) => ({ ...p, index: i })),
    multiple: true,
    cuts: keptCuts.length ? keptCuts : cuts,
  };
}

export function sourceForSplit(opts: {
  diarizationMd?: string | null;
  transcript: string;
}): string {
  return sessionSplitSource(opts.diarizationMd?.trim() || opts.transcript);
}
