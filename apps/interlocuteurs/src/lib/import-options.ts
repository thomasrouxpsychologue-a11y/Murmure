/** Optional hints the user gives before an import. */

export type ImportOptions = { speakerCount?: number; vocabulary?: string[] };

export const MAX_SPEAKER_COUNT = 10;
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
