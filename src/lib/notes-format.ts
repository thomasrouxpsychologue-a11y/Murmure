/**
 * Turn imported diarization text into readable notes: title, sections,
 * speaker turns and short paragraphs. Display only — the source text is
 * never rewritten, and every word of it stays in the result.
 */

import type { DiarizationResult } from "./diarization-types";

export type NotesContent =
  | { kind: "p"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: string[] };

export type NotesBlock =
  | { kind: "heading"; text: string }
  | { kind: "divider" }
  | { kind: "prose"; content: NotesContent[] }
  | {
      kind: "turn";
      speaker: number;
      time?: string;
      overlap?: boolean;
      content: NotesContent[];
    };

export type NotesSpeaker = {
  label: string;
  /** Stable color slot, in the same order as Interlocuteurs. */
  color: number;
  turns: number;
  words: number;
};

export type FormattedNotes = {
  title: string | null;
  meta: string[];
  speakers: NotesSpeaker[];
  blocks: NotesBlock[];
  words: number;
  turns: number;
};

export type ParseOptions = {
  /** Speaker names already known, e.g. from the Markdown a plain text came from. */
  knownSpeakers?: string[];
  /** Section headings already known for the same reason. */
  knownHeadings?: string[];
  knownTitle?: string | null;
};

/* ---------- words and paragraphs ---------- */

export function countWords(text: string): number {
  return (text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? []).length;
}

const PARAGRAPH_TARGET = 320;
const PARAGRAPH_MAX = 480;
const UNPUNCTUATED_MAX = 900;

const ABBREVIATION =
  /(?:^|[\s(«"“])(?:M|Mme|Mmes|Mlle|MM|Dr|Pr|Me|St|Ste|cf|Cf|ex|Ex|etc|env|vol|chap|p|pp|n°|no|av|apr|J\.-C|Mr|Mrs|Ms|\p{Lu})\.$/u;

/** Sentences of a paragraph; joining them with spaces gives the text back. */
function splitSentences(text: string): string[] {
  const out: string[] = [];
  const re = /[.!?…]+["»”’)\]]*\s+(?=["«“(\[—–-]?\s*[\p{Lu}\p{N}«"“(])/gu;
  let start = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = m.index + m[0].trimEnd().length;
    const sentence = text.slice(start, end);
    if (ABBREVIATION.test(sentence)) continue;
    out.push(sentence);
    start = m.index + m[0].length;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

function splitUnpunctuated(text: string): string[] {
  if (text.length <= UNPUNCTUATED_MAX) return [text];
  const parts = Math.ceil(text.length / 600);
  const size = text.length / parts;
  const out: string[] = [];
  let start = 0;
  for (let i = 1; i < parts; i++) {
    const target = Math.round(size * i);
    const window = text.slice(target - 120, target + 120);
    const soft = window.search(/[,;:]\s/);
    let cut = soft >= 0 ? target - 120 + soft + 1 : text.indexOf(" ", target);
    if (cut <= start) cut = text.indexOf(" ", start + 1);
    if (cut < 0) break;
    out.push(text.slice(start, cut).trim());
    start = cut;
  }
  out.push(text.slice(start).trim());
  return out.filter(Boolean);
}

/** Break a long paragraph at sentence ends into readable chunks. */
export function splitParagraphs(raw: string): string[] {
  const text = raw.trim();
  if (!text) return [];
  if (text.length <= PARAGRAPH_MAX) return [text];

  const sentences = splitSentences(text).flatMap(splitUnpunctuated);
  const parts = Math.max(2, Math.round(text.length / (PARAGRAPH_TARGET + 60)));
  const size = text.length / parts;
  const out: string[] = [];
  let cur = "";
  for (const s of sentences) {
    if (cur && cur.length >= size * 0.6 && cur.length + s.length / 2 > size) {
      out.push(cur);
      cur = s;
    } else {
      cur = cur ? `${cur} ${s}` : s;
    }
  }
  if (cur) {
    const last = out[out.length - 1];
    if (last && cur.length < 100 && last.length + cur.length < PARAGRAPH_MAX + 100) {
      out[out.length - 1] = `${last} ${cur}`;
    } else out.push(cur);
  }
  return out;
}

/* ---------- speaker labels ---------- */

function keyOf(label: string): string {
  return label
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const GENERIC_SPEAKER =
  /^(?:locuteur|locutrice|speaker|spk|interlocuteur|interlocutrice|intervenant|intervenante|participant|participante|orateur|voix|voice|personne|patient|patiente)(?:[\s_#-]*(?:\d{1,3}|[a-z]))?$/;
const NUMBERED_SPEAKER =
  /^(?:locuteur|locutrice|speaker|spk|interlocuteur|interlocutrice|intervenant|intervenante|participant|participante|orateur|voix|voice|personne)[\s_#-]*(?:\d{1,3}|[a-z])$/;

const ROLES = new Set(
  [
    "psy", "psychologue", "therapeute", "psychotherapeute", "clinicien", "clinicienne",
    "praticien", "praticienne", "medecin", "docteur", "psychiatre", "infirmier",
    "infirmiere", "educateur", "educatrice", "animateur", "animatrice", "moderateur",
    "moderatrice", "client", "cliente", "consultant", "consultante", "superviseur",
    "superviseuse", "moi", "mere", "pere", "maman", "papa", "enfant", "parent",
    "la mere", "le pere", "l'enfant", "l’enfant", "le patient", "la patiente",
    "le psychologue", "la psychologue", "le therapeute", "la therapeute",
    "locuteur inconnu", "inconnu", "unknown", "unknown speaker", "tous", "ensemble",
  ],
);

const NOT_SPEAKERS = new Set(
  [
    "date", "heure", "horaire", "duree", "lieu", "titre", "objet", "sujet", "sujets",
    "sujets abordes", "theme", "themes", "contexte", "note", "notes", "nb", "n.b", "n.b.",
    "remarque", "remarques", "attention", "important", "rappel", "exemple", "ex",
    "conclusion", "introduction", "resume", "synthese", "bilan", "objectif", "objectifs",
    "decision", "decisions", "action", "actions", "presents", "absents", "excuses",
    "participants", "intervenants", "interlocuteurs", "locuteurs", "source", "fichier",
    "lien", "url", "http", "https", "tel", "telephone", "email", "e-mail", "adresse",
    "resultat", "probleme", "solution", "hypothese", "hypotheses", "total", "budget",
    "prochaine etape", "prochaines etapes", "a faire", "a retenir", "points cles",
    "ordre du jour", "en attente", "en attentes", "discussion", "transcription",
    "retranscription", "diarisation", "narration", "participants presents",
    "date d’enregistrement", "date d'enregistrement", "numero de seance", "seance",
    "reunion", "bonjour", "alors", "donc", "voila", "bref", "ensuite", "enfin",
    "d'abord", "d’abord", "premierement", "deuxiemement", "en fait", "en resume",
    "autre chose", "une chose", "une question", "ma question", "idee", "info", "infos",
    "ps", "p.s", "p.s.", "rdv", "rendez-vous", "motif", "observation", "observations",
    "analyse", "analyse clinique", "methode", "statut", "type", "format", "langue",
  ],
);

const DIARIZATION_SECTION =
  /^(?:diarisation|narration(?: diarisee)?|transcription|retranscription|transcript|texte diarise|dialogue|echanges?|verbatim|tours de parole)\b/;

function isGeneric(label: string): boolean {
  return GENERIC_SPEAKER.test(keyOf(label));
}

function isRole(label: string): boolean {
  const k = keyOf(label);
  return isGeneric(label) || ROLES.has(k) || /^(?:dr|pr|m|mme|mlle|me)\.? \p{L}/u.test(k);
}

function isNotSpeaker(label: string): boolean {
  return NOT_SPEAKERS.has(keyOf(label).replace(/\s*[:.]$/, ""));
}

const PARTICLES = new Set(["de", "du", "des", "la", "le", "d'", "van", "von", "et", "&"]);

/** "Camille", "Jean-Marc Dupont", "Mme Durand", "Claire (mère)". */
function looksLikeName(label: string): boolean {
  const core = label.replace(/\s*\([^)]{1,30}\)$/, "").trim();
  if (!core || core.length > 40 || isNotSpeaker(core)) return false;
  if (!/^[\p{Lu}\p{N}]/u.test(core) || !/\p{L}/u.test(core)) return false;
  if (/[,;!?/=<>@]/.test(core)) return false;
  const words = core.split(/\s+/);
  if (words.length > 4) return false;
  if (/\.$/.test(core) && !/^(?:Dr|Pr|M|Mme|Mlle|Me|Mr)\.?$/i.test(words[words.length - 1]!)) {
    return false;
  }
  return words.every(
    (w, i) =>
      /^[\p{Lu}\p{N}][\p{L}\p{N}'’._-]*$/u.test(w) ||
      (i > 0 && (PARTICLES.has(w) || /^d['’]\p{Lu}/u.test(w))),
  );
}

function displayLabel(label: string): string {
  return label.replace(/\s+/g, " ").trim();
}

/* ---------- line patterns ---------- */

const CLOCK = String.raw`\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?`;
const RANGE = String.raw`${CLOCK}(?:\s*(?:-{1,2}>?|–|—|à|a)\s*${CLOCK})?`;
const LEADING_TIME = new RegExp(String.raw`^(?:[[(]\s*(${RANGE})\s*[)\]]|(${RANGE}))\s*[-–—|·:]?\s*`);
const TRAILING_TIME = new RegExp(
  String.raw`^(.+?)\s*[-–—|·,@]?\s*(?:[[(]\s*(${RANGE})\s*[)\]]|\s(${RANGE}))\s*:?$`,
);

function stripEmphasis(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(^|[^\p{L}\p{N}_])__(.+?)__(?![\p{L}\p{N}_])/gu, "$1$2")
    .replace(/(^|[^\p{L}\p{N}_])_([^_\s](?:[^_]*[^_\s])?)_(?![\p{L}\p{N}_])/gu, "$1$2")
    .replace(/(^|[^\w*])\*([^*\s](?:[^*]*[^*\s])?)\*(?![\w*])/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

function cleanTime(t: string | undefined): string | undefined {
  return t?.replace(/\s*(?:-{1,2}>?|–|—)\s*/, "–").trim() || undefined;
}

function takeTime(raw: string): { rest: string; time?: string } {
  let rest = raw.trim();
  let time: string | undefined;
  const lead = rest.match(LEADING_TIME);
  if (lead && rest.length > lead[0].length) {
    time = cleanTime(lead[1] ?? lead[2]);
    rest = rest.slice(lead[0].length).trim();
  }
  if (!time) {
    const trail = rest.match(TRAILING_TIME);
    if (trail) {
      time = cleanTime(trail[2] ?? trail[3]);
      rest = trail[1]!.trim();
    }
  }
  return { rest, time };
}

type Inline = { label: string; text: string; time?: string; bold: boolean; bullet: boolean };

function parseInline(line: string): Inline | null {
  let s = line.trim();
  let bullet = false;
  const b = s.match(/^[-*+•–—]\s+/);
  if (b) {
    bullet = true;
    s = s.slice(b[0].length);
  }
  let time: string | undefined;
  const lead = s.match(LEADING_TIME);
  if (lead) {
    time = cleanTime(lead[1] ?? lead[2]);
    s = s.slice(lead[0].length);
  }

  let label: string | undefined;
  let text = "";
  let bold = false;

  // **Nom :** texte · **Nom** : texte · **Nom** (00:12) : texte
  const strong = s.match(/^(\*\*|__)(.{1,70}?)\1\s*(.*)$/);
  if (strong) {
    const inner = strong[2]!.trim();
    const after = strong[3]!;
    bold = true;
    if (/:$/.test(inner)) {
      label = inner.replace(/\s*:$/, "");
      text = after;
    } else {
      const m = after.match(new RegExp(String.raw`^((?:[-–—]\s*)?[[(]?\s*(?:${RANGE})\s*[\])]?)?\s*:\s*(.*)$`));
      if (m) {
        label = inner;
        text = m[2]!;
        if (m[1]) time = time ?? takeTime(`x ${m[1]}`).time;
      } else {
        const innerColon = inner.match(/^([^:]{1,50}?)\s*:\s+(.+)$/);
        if (innerColon) {
          label = innerColon[1]!;
          text = `${innerColon[2]} ${after}`.trim();
        }
      }
    }
    if (label === undefined) return null;
  } else {
    const bracket = s.match(/^\[([^\]\d][^\]]{0,40})\]\s*:?\s+(.+)$/);
    if (bracket) {
      label = bracket[1]!;
      text = bracket[2]!;
      if (!time && !isRole(label) && !looksLikeName(label)) return null;
    } else {
      const m = s.match(new RegExp(String.raw`^((?:[^:]|\d:\d){1,70}?)\s*:(?!\/\/|\d)\s*(.*)$`));
      if (!m) return null;
      label = m[1]!;
      text = m[2]!;
    }
  }

  const taken = takeTime(stripEmphasis(label));
  const clean = taken.rest.replace(/\s*[-–—]$/, "").trim();
  time = time ?? taken.time;
  if (!time) {
    const after = text.match(new RegExp(String.raw`^[[(]\s*(${RANGE})\s*[)\]]\s*`));
    if (after && text.length > after[0].length) {
      time = cleanTime(after[1]);
      text = text.slice(after[0].length);
    }
  }
  if (!clean || clean.length > 50 || !/\p{L}/u.test(clean)) return null;
  if (clean.split(/\s+/).length > 6 || /[.!?;,]\s/.test(clean.replace(/^(?:Dr|Pr|M|Mme|Mlle|Me|Mr)\.\s/, ""))) {
    return null;
  }
  return { label: clean, text: text.trim(), time, bold, bullet };
}

/* ---------- tokenization ---------- */

type Token =
  | { t: "blank" }
  | { t: "hr" }
  | { t: "heading"; level: number; text: string; label: string; time?: string; speaker?: boolean }
  | { t: "line"; text: string; inline: Inline | null; alone?: { label: string; time?: string; bold: boolean }; speaker?: "inline" | "alone"; heading?: boolean; title?: boolean; meta?: boolean; timeOnly?: string; drop?: boolean };

const LIST_ITEM = /^([-*+•])\s+(.+)$/;
const ORDERED_ITEM = /^(\d{1,3})[.)]\s+(.+)$/;

function tokenize(src: string): Token[] {
  const lines = src.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const tokens: Token[] = [];
  const srtTime = new RegExp(String.raw`^(${CLOCK})\s*-->\s*(${CLOCK})`);
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!.trim();
    if (!text) {
      tokens.push({ t: "blank" });
      continue;
    }
    if (/^(?:```|~~~)\w*$/.test(text)) {
      tokens.push({ t: "blank" });
      continue;
    }
    if (/^([-*_])(?:\s*\1){2,}$/.test(text)) {
      tokens.push({ t: "hr" });
      continue;
    }
    const h = text.match(/^(#{1,6})\s+(.+?)(?:\s+#+)?$/);
    if (h) {
      const plain = stripEmphasis(h[2]!);
      const taken = takeTime(plain);
      tokens.push({
        t: "heading",
        level: h[1]!.length,
        text: plain,
        label: taken.rest.replace(/\s*:$/, ""),
        time: taken.time,
      });
      continue;
    }
    const srt = text.match(srtTime);
    if (srt) {
      const prev = tokens[tokens.length - 1];
      if (prev?.t === "line" && /^\d+$/.test(prev.text)) prev.drop = true;
      tokens.push({
        t: "line",
        text,
        inline: null,
        timeOnly: cleanTime(`${srt[1]!.replace(/[.,]\d+$/, "")}–${srt[2]!.replace(/[.,]\d+$/, "")}`),
      });
      continue;
    }

    const tok: Token = { t: "line", text, inline: parseInline(text) };
    const only = text.match(new RegExp(String.raw`^[[(]?\s*(${RANGE})\s*[\])]?$`));
    if (only) {
      tok.timeOnly = cleanTime(only[1]);
      tok.inline = null;
    } else if (text.length <= 80) {
      const bold = /^(?:\*\*|__).+(?:\*\*|__):?$/.test(text);
      const taken = takeTime(stripEmphasis(text));
      const label = taken.rest.replace(/\s*:$/, "").replace(/^\[(.+)\]$/, "$1").trim();
      if (label && label.length <= 50 && !/[:!?]$/.test(label) && !LIST_ITEM.test(text)) {
        tok.alone = { label, time: taken.time, bold };
      }
    }
    tokens.push(tok);
  }
  return tokens;
}

type LineToken = Extract<Token, { t: "line" }>;
type HeadingToken = Extract<Token, { t: "heading" }>;

function bump(map: Map<string, number>, k: string) {
  map.set(k, (map.get(k) ?? 0) + 1);
}

/* ---------- classification ---------- */

function classify(tokens: Token[], opts: ParseOptions) {
  const known = new Set((opts.knownSpeakers ?? []).map(keyOf));
  const knownHeadings = new Set((opts.knownHeadings ?? []).map(keyOf));

  // Inline candidates.
  const inlineCount = new Map<string, number>();
  let contentLines = 0;
  let nameCandidates = 0;
  const nameSet = new Set<string>();
  for (const tok of tokens) {
    if (tok.t !== "line" || tok.drop || tok.timeOnly) continue;
    contentLines++;
    const c = tok.inline;
    if (!c) continue;
    const k = keyOf(c.label);
    bump(inlineCount, k);
    if (looksLikeName(c.label) && (!c.bullet || c.bold)) {
      nameCandidates++;
      nameSet.add(k);
    }
  }
  const repeatedNames = Array.from(nameSet).filter((k) => (inlineCount.get(k) ?? 0) >= 2).length;
  const dialogue =
    nameSet.size >= 2 &&
    (repeatedNames >= 1 || nameCandidates >= Math.max(2, contentLines * 0.5));

  for (const tok of tokens) {
    if (tok.t !== "line" || !tok.inline) continue;
    const c = tok.inline;
    const k = keyOf(c.label);
    const n = inlineCount.get(k) ?? 0;
    const short = c.label.split(/\s+/).length <= 4;
    let ok = false;
    if (known.has(k)) ok = true;
    else if (isNotSpeaker(c.label)) ok = false;
    else if (isGeneric(c.label)) ok = true;
    else if (c.time && short) ok = true;
    else if (isRole(c.label)) ok = !c.bullet || n >= 2;
    else if (c.bold) ok = short && (n >= 2 || (looksLikeName(c.label) && (!c.bullet || dialogue)));
    else if (c.bullet) ok = n >= 2 && looksLikeName(c.label);
    else if (n >= 2) ok = short && /^[\p{Lu}\p{N}]/u.test(c.label) && !/[.!?]$/.test(c.label);
    else ok = dialogue && looksLikeName(c.label);
    if (ok) tok.speaker = "inline";
  }

  // Markdown headings.
  const headings = tokens
    .map((tok, i) => ({ tok, i }))
    .filter((x): x is { tok: HeadingToken; i: number } => x.tok.t === "heading");
  const headingCount = new Map<string, number>();
  for (const { tok } of headings) bump(headingCount, `${tok.level}|${keyOf(tok.label)}`);

  const bodyHasInline = (start: number) => {
    for (let j = start + 1; j < tokens.length; j++) {
      const t = tokens[j]!;
      if (t.t === "heading") return false;
      if (t.t === "line" && t.speaker) return true;
    }
    return false;
  };
  const hasBody = (start: number) => {
    for (let j = start + 1; j < tokens.length; j++) {
      const t = tokens[j]!;
      if (t.t === "heading") return false;
      if (t.t === "line") return true;
    }
    return false;
  };

  const hasDiarizationSection = headings.some(
    ({ tok }) => tok.level >= 2 && /^(?:diarisation|narration)/.test(keyOf(tok.label)),
  );
  const sub = headings.filter(({ tok }) => tok.level >= 3);
  const subLooksSpoken =
    !hasDiarizationSection &&
    sub.length >= 2 &&
    (sub.some(({ tok }) => (headingCount.get(`${tok.level}|${keyOf(tok.label)}`) ?? 0) >= 2) ||
      (sub.every(({ tok }) => isRole(tok.label) || (looksLikeName(tok.label) && tok.label.split(/\s+/).length <= 3))));

  let sectionLevel = 0;
  for (const { tok, i } of headings) {
    if (tok.level === 1) {
      sectionLevel = 0;
      continue;
    }
    if (sectionLevel && tok.level <= sectionLevel) sectionLevel = 0;
    const k = keyOf(tok.label);
    const n = headingCount.get(`${tok.level}|${k}`) ?? 0;
    if (DIARIZATION_SECTION.test(k) && !known.has(k)) {
      if (/^(?:diarisation|narration)/.test(k)) sectionLevel = tok.level;
      continue;
    }
    if (known.has(k) || NUMBERED_SPEAKER.test(k)) {
      tok.speaker = true;
      continue;
    }
    if (bodyHasInline(i)) continue;
    if (sectionLevel && tok.level > sectionLevel) tok.speaker = true;
    else if (isNotSpeaker(tok.label)) tok.speaker = false;
    else if (tok.time && hasBody(i)) tok.speaker = true;
    else if (n >= 2 && tok.label.length <= 50) tok.speaker = true;
    else if (tok.level >= 3) tok.speaker = isRole(tok.label) || subLooksSpoken;
    else tok.speaker = isRole(tok.label) && hasBody(i);
  }

  // Speaker names alone on a line.
  const aloneCount = new Map<string, number>();
  const isolated = (i: number) => {
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    return (!prev || prev.t !== "line") && (!next || next.t !== "line");
  };
  const startsBlock = (i: number) => {
    const prev = tokens[i - 1];
    return !prev || prev.t !== "line" || Boolean(prev.timeOnly);
  };
  const followed = (i: number) => {
    for (let j = i + 1; j < tokens.length; j++) {
      const t = tokens[j]!;
      if (t.t === "blank") continue;
      return t.t === "line";
    }
    return false;
  };
  tokens.forEach((tok, i) => {
    if (tok.t === "line" && tok.alone && !tok.speaker && startsBlock(i)) {
      bump(aloneCount, keyOf(tok.alone.label));
    }
  });

  const aloneDialogue = Array.from(aloneCount.values()).some((n) => n >= 2);
  const hasMarkdown = headings.length > 0;
  let inFlatDiarization = false;
  let expectLabel = false;
  const firstIdx = tokens.findIndex((t) => t.t !== "blank");

  tokens.forEach((tok, i) => {
    if (tok.t === "heading") {
      inFlatDiarization = false;
      return;
    }
    if (tok.t !== "line" || tok.drop || tok.timeOnly) return;
    const plainKey = keyOf(stripEmphasis(tok.text));
    if (!hasMarkdown && i === firstIdx && opts.knownTitle && plainKey === keyOf(opts.knownTitle)) {
      tok.title = true;
      tok.speaker = undefined;
      return;
    }
    if (knownHeadings.has(plainKey) && !known.has(plainKey)) {
      tok.heading = true;
      tok.speaker = undefined;
      return;
    }
    const a = tok.alone;
    const k = a ? keyOf(a.label) : "";
    if (a && /^(?:diarisation|narration diarisee|transcription|retranscription)$/.test(k) && !known.has(k)) {
      tok.heading = true;
      tok.speaker = undefined;
      inFlatDiarization = /^(?:diarisation|narration)/.test(k);
      expectLabel = true;
      return;
    }
    if (tok.speaker) {
      if (!(tok.inline && !tok.inline.text)) {
        expectLabel = inFlatDiarization;
        return;
      }
    }
    if (!a) {
      expectLabel = inFlatDiarization;
      return;
    }
    const n = aloneCount.get(k) ?? 0;
    const colonOnly = /:(?:\*\*|__)?$/.test(tok.text);
    let ok = false;
    if (known.has(k)) ok = true;
    else if (isNotSpeaker(a.label) || !followed(i)) ok = false;
    else if (NUMBERED_SPEAKER.test(k)) ok = true;
    else if (a.time) ok = looksLikeName(a.label) || isRole(a.label) || n >= 2;
    else if (inFlatDiarization && expectLabel && isolated(i) && a.label.split(/\s+/).length <= 6 && !/[.!?…,;]$/.test(a.label)) ok = true;
    else if (!startsBlock(i)) ok = false;
    else if (n >= 2 && (looksLikeName(a.label) || isRole(a.label))) ok = true;
    else if ((a.bold || colonOnly) && isRole(a.label)) ok = true;
    else if ((a.bold || colonOnly) && aloneDialogue && looksLikeName(a.label)) ok = true;
    if (ok) {
      tok.speaker = "alone";
      expectLabel = false;
    } else {
      expectLabel = inFlatDiarization;
    }
  });

  // Flattened Interlocuteurs export: title, then date, then "Diarisation".
  if (!hasMarkdown && firstIdx >= 0) {
    const head: LineToken[] = [];
    let reached = false;
    for (let i = firstIdx; i < tokens.length && head.length <= 3; i++) {
      const t = tokens[i]!;
      if (t.t === "blank") continue;
      if (t.t !== "line") break;
      if (t.heading) {
        reached = true;
        break;
      }
      head.push(t);
    }
    const first = head[0];
    if (reached && first && !first.speaker && first.text.length <= 120 && !/[.!?]$/.test(first.text)) {
      first.title = true;
      for (const t of head.slice(1)) if (!t.speaker && t.text.length <= 120) t.meta = true;
    }
  }
}

/* ---------- assembly ---------- */

class Builder {
  notes: FormattedNotes = { title: null, meta: [], speakers: [], blocks: [], words: 0, turns: 0 };
  private index = new Map<string, number>();
  current: Extract<NotesBlock, { kind: "turn" | "prose" }> | null = null;
  private para: string[] = [];

  speaker(label: string, key = keyOf(label), color?: number): number {
    let i = this.index.get(key);
    if (i === undefined) {
      i = this.notes.speakers.length;
      this.index.set(key, i);
      this.notes.speakers.push({ label: displayLabel(label), color: color ?? i, turns: 0, words: 0 });
    }
    return i;
  }

  flush() {
    if (!this.para.length) return;
    const text = this.para.join(" ");
    this.para = [];
    const target = this.target();
    for (const p of splitParagraphs(text)) target.content.push({ kind: "p", text: p });
  }

  private target() {
    if (!this.current) {
      this.current = { kind: "prose", content: [] };
      this.notes.blocks.push(this.current);
    }
    return this.current;
  }

  block(b: NotesBlock) {
    this.flush();
    this.current = null;
    this.notes.blocks.push(b);
  }

  turn(speaker: number, time?: string) {
    this.flush();
    const last = this.current;
    if (last?.kind === "turn" && last.speaker === speaker) {
      if (!last.time && time) last.time = time;
      return last;
    }
    const t: Extract<NotesBlock, { kind: "turn" }> = { kind: "turn", speaker, time, content: [] };
    this.notes.blocks.push(t);
    this.current = t;
    return t;
  }

  line(text: string) {
    const quote = text.match(/^>\s?(.*)$/);
    if (quote) {
      this.flush();
      const body = quote[1]!.trim();
      if (!body) return;
      const c = this.target().content;
      const last = c[c.length - 1];
      if (last?.kind === "quote" && this.inQuote) last.text += ` ${body}`;
      else c.push({ kind: "quote", text: body });
      this.inQuote = true;
      return;
    }
    this.inQuote = false;
    const ul = text.match(LIST_ITEM);
    const ol = ul ? null : text.match(ORDERED_ITEM);
    if (ul || ol) {
      this.flush();
      const c = this.target().content;
      const last = c[c.length - 1];
      const ordered = Boolean(ol);
      const item = (ul ?? ol)![2]!;
      if (last?.kind === "list" && last.ordered === ordered) last.items.push(item);
      else c.push({ kind: "list", ordered, start: ol ? Number(ol[1]) : 1, items: [item] });
      return;
    }
    // Hard-wrapped lines join; lines that end a sentence stay separate paragraphs.
    const prev = this.para[this.para.length - 1];
    if (prev && /[.!?…:»"”)]$/.test(prev) && !/^\p{Ll}/u.test(text)) this.flush();
    this.para.push(text);
  }

  append(text: string) {
    this.para.push(text);
  }

  inQuote = false;

  blank() {
    this.flush();
    this.inQuote = false;
  }

  done(): FormattedNotes {
    this.flush();
    const n = this.notes;
    for (const b of n.blocks) {
      if (b.kind !== "turn" && b.kind !== "prose") continue;
      const w = b.content.reduce(
        (sum, c) => sum + countWords(c.kind === "list" ? c.items.join(" ") : c.text),
        0,
      );
      n.words += w;
      if (b.kind === "turn") {
        n.turns++;
        const s = n.speakers[b.speaker]!;
        s.turns++;
        s.words += w;
      }
    }
    dropSilentSpeakers(n);
    return n;
  }
}

/** Drop speakers who never spoke, and the empty turns that listed them. */
function dropSilentSpeakers(n: FormattedNotes) {
  if (!n.speakers.some((s) => s.words <= 0)) return;
  const remap = new Map<number, number>();
  const kept: NotesSpeaker[] = [];
  n.speakers.forEach((speaker, i) => {
    if (speaker.words <= 0) return;
    remap.set(i, kept.length);
    kept.push(speaker);
  });
  n.speakers = kept;
  n.blocks = n.blocks.filter((block) => {
    if (block.kind !== "turn") return true;
    const next = remap.get(block.speaker);
    if (next === undefined) {
      n.turns = Math.max(0, n.turns - 1);
      return false;
    }
    block.speaker = next;
    return true;
  });
}

/** Displayed share of spoken words, rounded like the notes chips. */
export function speakerSharePercent(words: number, spoken: number): number {
  if (!(spoken > 0) || !(words > 0)) return 0;
  return Math.round((words / spoken) * 100);
}

/**
 * Speakers shown in the list, the percentages and the interlocutor count.
 * A speaker whose share rounds to 0 % is left out; remaining shares use
 * the words of the speakers that stay.
 */
export function shownSpeakers(notes: FormattedNotes): NotesSpeaker[] {
  const spoken = notes.speakers.reduce((sum, speaker) => sum + speaker.words, 0);
  if (spoken <= 0) return [];
  const shown = notes.speakers.filter(
    (speaker) => speaker.words > 0 && speakerSharePercent(speaker.words, spoken) > 0,
  );
  return shown.length ? shown : notes.speakers.filter((speaker) => speaker.words > 0);
}

const LEADING_BRACKET_TIME = new RegExp(String.raw`^[[(]\s*${RANGE}\s*[)\]]`);

const META_LINE = /^(?:date|heure|duree|lieu|source|fichier|participants|presents|interlocuteurs|locuteurs|intervenants)\b[^:]{0,25}:/;

export function parseNotes(src: string, opts: ParseOptions = {}): FormattedNotes {
  const tokens = tokenize(src);
  classify(tokens, opts);
  const b = new Builder();
  let pendingTime: string | undefined;
  let preamble = true;

  for (const tok of tokens) {
    if (tok.t === "blank") {
      b.blank();
      continue;
    }
    if (tok.t === "hr") {
      b.block({ kind: "divider" });
      continue;
    }
    if (tok.t === "heading") {
      if (tok.speaker) {
        preamble = false;
        b.turn(b.speaker(tok.label), tok.time ?? pendingTime);
        pendingTime = undefined;
      } else if (tok.level === 1 && b.notes.title === null && preamble) {
        b.notes.title = tok.text;
      } else {
        preamble = false;
        b.block({ kind: "heading", text: tok.text });
      }
      continue;
    }
    if (tok.drop) continue;
    if (tok.timeOnly) {
      b.flush();
      if (pendingTime) b.line(pendingTime);
      b.flush();
      pendingTime = tok.timeOnly;
      continue;
    }
    if (tok.title) {
      b.notes.title = stripEmphasis(tok.text);
      continue;
    }
    if (tok.heading) {
      preamble = false;
      b.block({ kind: "heading", text: stripEmphasis(tok.text) });
      continue;
    }
    if (tok.speaker === "alone" && tok.alone) {
      preamble = false;
      b.turn(b.speaker(tok.alone.label), tok.alone.time ?? pendingTime);
      pendingTime = undefined;
      continue;
    }
    if (tok.speaker === "inline" && tok.inline) {
      preamble = false;
      b.turn(b.speaker(tok.inline.label), tok.inline.time ?? pendingTime);
      pendingTime = undefined;
      if (tok.inline.text) b.line(tok.inline.text);
      continue;
    }
    if (preamble && b.notes.title !== null) {
      const italic = /^([_*])[^_*].*\1$/.test(tok.text) && !tok.text.startsWith("**");
      if (tok.meta || italic || META_LINE.test(keyOf(stripEmphasis(tok.text)))) {
        b.notes.meta.push(stripEmphasis(tok.text));
        continue;
      }
    }
    preamble = false;
    if (pendingTime || LEADING_BRACKET_TIME.test(tok.text)) b.flush();
    if (pendingTime) {
      b.line(`[${pendingTime}] ${tok.text}`);
      pendingTime = undefined;
      continue;
    }
    b.line(tok.text);
  }
  if (pendingTime) b.line(pendingTime);
  return b.done();
}

/* ---------- structured diarization ---------- */

function formatClock(sec: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Pause after which the same speaker starts a new paragraph. */
const PAUSE_SEC = 2;

export function notesFromDiarization(result: DiarizationResult): FormattedNotes {
  const b = new Builder();
  b.notes.title = result.title?.trim() || null;
  const speakers = Array.isArray(result.speakers) ? result.speakers : [];
  const byId = new Map(speakers.map((s, i) => [s.id, { label: s.label || "Locuteur", color: i }]));

  let open: { id: string; end: number; start: number; turn: Extract<NotesBlock, { kind: "turn" }> } | null = null;
  const close = () => {
    if (open) open.turn.time = `${formatClock(open.start)}–${formatClock(open.end)}`;
  };
  for (const seg of result.segments ?? []) {
    const text = (seg?.text ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const start = Number(seg.start) || 0;
    const end = Math.max(start, Number(seg.end) || 0);
    if (open && open.id === seg.speakerId) {
      if (start - open.end > PAUSE_SEC) b.flush();
      open.end = Math.max(open.end, end);
    } else {
      close();
      const info = byId.get(seg.speakerId);
      const idx = b.speaker(info?.label ?? "Locuteur", `id:${seg.speakerId}`, info?.color);
      b.flush();
      b.current = null;
      open = { id: seg.speakerId, start, end, turn: b.turn(idx) };
    }
    if (seg.overlap) open.turn.overlap = true;
    b.append(text);
  }
  close();
  return b.done();
}

/* ---------- choosing what to show ---------- */

function letters(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function contentText(c: NotesContent): string {
  return c.kind === "list" ? c.items.join(" ") : c.text;
}

function spokenText(notes: FormattedNotes): string {
  return letters(
    notes.blocks
      .map((b) => (b.kind === "turn" || b.kind === "prose" ? b.content.map(contentText).join(" ") : ""))
      .join(" "),
  );
}

/** True when the Markdown carries the same words and speakers as the segments. */
function matchesSegments(md: FormattedNotes, seg: FormattedNotes): boolean {
  if (spokenText(md) !== spokenText(seg)) return false;
  const order = (n: FormattedNotes) => {
    const out: string[] = [];
    for (const b of n.blocks) {
      if (b.kind !== "turn") continue;
      const k = letters(n.speakers[b.speaker]!.label);
      if (out[out.length - 1] !== k) out.push(k);
    }
    return out.join("|");
  };
  const extraHeading = md.blocks.some(
    (b) => b.kind === "heading" && !DIARIZATION_SECTION.test(keyOf(b.text)),
  );
  return !extraHeading && (md.meta.length <= 1 || isFileHeader(md.meta)) && order(md) === order(seg);
}

/** Details at the top of a Markdown file saved by Interlocuteurs. */
function isFileHeader(meta: string[]): boolean {
  return meta.length === 3 && /^Date :/.test(meta[0]!) && /^Durée :/.test(meta[1]!) && /^Locuteurs :/.test(meta[2]!);
}

/** Same words, ignoring Markdown marks and spacing. */
export function sameText(a: string, b: string): boolean {
  return letters(a) === letters(b);
}

/** Same words, also when the Markdown only wraps the transcript in a title. */
export function coversText(md: string, transcript: string): boolean {
  if (!transcript.trim() || sameText(md, transcript)) return true;
  const saved = md.match(/^# [^\n]*\n\n\*\*Date\*\* : [^\n]*\n\n\*\*Durée\*\* : [^\n]*\n\n\*\*Locuteurs\*\* : [^\n]*\n\n([\s\S]*)$/);
  if (saved) {
    const body = saved[1]!.replace(/^##\s+(?:diarisation|narration|transcription|retranscription)\b[^\n]*$/gim, "");
    if (sameText(body, transcript)) return true;
  }
  const wrapped = md.match(/^#\s[^\n]*\n+(?:_[^\n]*_\n+)?##\s+Transcription\s*\n([\s\S]*)$/);
  return Boolean(wrapped && sameText(wrapped[1]!, transcript));
}

export function hintsFrom(notes: FormattedNotes): ParseOptions {
  return {
    knownSpeakers: notes.speakers.map((s) => s.label),
    knownHeadings: notes.blocks.flatMap((b) => (b.kind === "heading" ? [b.text] : [])),
    knownTitle: notes.title,
  };
}

export type NotesSource = {
  notes: FormattedNotes;
  /** Which stored text the notes show. */
  from: "segments" | "markdown" | "transcript";
  /** The transcript says the same as what is shown, so one view covers both. */
  coversTranscript: boolean;
};

/**
 * Pick the richest faithful view of a note. Markdown edited in Interlocuteurs
 * wins over the segments it came from, so no edit is hidden.
 */
export function resolveNotes(input: {
  transcript: string;
  diarizationMd?: string | null;
  diarization?: DiarizationResult | null;
}): NotesSource {
  const transcript = input.transcript ?? "";
  const md = input.diarizationMd?.trim() ? input.diarizationMd : "";
  const parsedMd = md ? parseNotes(md) : null;

  if (input.diarization?.segments?.length) {
    const seg = notesFromDiarization(input.diarization);
    const fromTranscript = parseNotes(transcript, hintsFrom(seg));
    const covers =
      !transcript.trim() ||
      spokenText(fromTranscript) === spokenText(seg) ||
      letters(transcript) === spokenText(seg) ||
      (md !== "" && (sameText(md, transcript) || coversText(md, transcript)));
    if (!parsedMd || matchesSegments(parsedMd, seg)) {
      if (parsedMd) {
        seg.title = parsedMd.title ?? seg.title;
        seg.meta = parsedMd.meta;
      }
      return { notes: seg, from: "segments", coversTranscript: covers };
    }
    return { notes: parsedMd, from: "markdown", coversTranscript: covers };
  }

  if (parsedMd) {
    return {
      notes: parsedMd,
      from: "markdown",
      coversTranscript: coversText(md, transcript),
    };
  }
  return { notes: parseNotes(transcript), from: "transcript", coversTranscript: true };
}
