/** Optional hints the user gives before an import. */

export type ImportOptions = {
  speakerCount?: number;
  vocabulary?: string[];
  /** Names of the people present. */
  people?: string[];
  /** The user listed `people` in the order they first speak. */
  peopleInOrder?: boolean;
  /** The user validated `speakerCount`; the diarization keeps that many voices. */
  speakerLock?: boolean;
};

export const MAX_SPEAKER_COUNT = 20;
export const MAX_NAME_CHARS = 40;
export const MAX_VOCABULARY_CHARS = 4000;
const MAX_TERMS = 200;
const MAX_TERM_CHARS = 100;

export function parseSpeakerCount(value: string | number | undefined | null): number | undefined {
  const n = Number(String(value ?? "").trim());
  return Number.isInteger(n) && n >= 1 && n <= MAX_SPEAKER_COUNT ? n : undefined;
}

/** Comma, semicolon or line separated terms, cleaned for the transcription call. */
export function parseVocabulary(value: string | undefined | null): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of (value ?? "").slice(0, MAX_VOCABULARY_CHARS).split(/[,;\n\r]+/)) {
    const term = raw
      .normalize("NFC")
      .replace(/[^\p{L}\p{M}\p{N}'’\-. &+]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_TERM_CHARS)
      .trim();
    const key = term.toLowerCase();
    if (!/[\p{L}\p{N}]/u.test(term) || seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= MAX_TERMS) break;
  }
  return terms;
}

/** Comparison key of a name: no case, accents or punctuation. */
export function nameKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/œ/g, "oe")
    .replace(/æ/g, "ae")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** One person's name, cleaned for display in the transcript and in Markdown. */
export function cleanName(raw: string): string {
  const name = raw
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}'’\-. ()]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_CHARS)
    .trim();
  return /[\p{L}\p{N}]/u.test(name) ? name : "";
}

/** Comma, semicolon or line separated names, without duplicates. */
export function parsePeople(value: string | readonly unknown[] | undefined | null): string[] {
  const items = typeof value === "string" ? value.slice(0, 2_000).split(/[,;\n\r]+/) : (value ?? []);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const name = cleanName(item.slice(0, 200));
    const key = nameKey(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= MAX_SPEAKER_COUNT) break;
  }
  return out;
}

/**
 * Number of speakers to look for. An explicit count wins, raised to the number
 * of names given. Two or more names stand for the count on their own; a single
 * name does not, since it is often just the one person the user knows.
 */
export function effectiveSpeakerCount(count: number | undefined, people: readonly string[] = []): number | undefined {
  if (count) return Math.min(MAX_SPEAKER_COUNT, Math.max(count, people.length));
  return people.length >= 2 ? Math.min(MAX_SPEAKER_COUNT, people.length) : undefined;
}

/** Vocabulary with the people's names added, so that they are spelled as given. */
export function vocabularyWithPeople(vocabulary: readonly string[], people: readonly string[]): string[] {
  if (!people.length) return [...vocabulary];
  const known = new Set(vocabulary.map(nameKey));
  const extra = parseVocabulary(people.filter((p) => !known.has(nameKey(p))).join(","));
  return [...vocabulary, ...extra].slice(0, MAX_TERMS);
}
