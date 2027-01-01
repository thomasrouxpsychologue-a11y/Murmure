/**
 * A compte rendu keeps every diarized passage.
 * The plan sections stay; the narrative section also carries the full source.
 */

import type { ReportKind } from "./report-templates";

/** Section of each plan that holds the spoken exchange. */
export const NARRATIVE_SECTION: Record<ReportKind, string> = {
  resume: "Résumé",
  clinique: "Analyse clinique",
  prochain: "Travail pour le prochain patient",
  facture: "Mentions",
  seance: "Analyse clinique",
  reunion: "Discussion",
  dipole: "Résumé",
};

const LEAD = "Échanges intégraux de la diarisation :";

function letters(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Diarized Markdown when there is one, otherwise the plain transcript. */
export function reportWritingSource(transcript: string, diarizationMd?: string | null): string {
  const md = diarizationMd?.trim() ?? "";
  return md || transcript.trim();
}

/** True when the report already contains the spoken words of the source, in order. */
export function reportHoldsDiarization(report: string, source: string): boolean {
  const src = letters(source);
  if (src.length < 24) return true;
  return letters(report).includes(src);
}

/** Keep speaker lines readable without adding a second plan of H2 sections. */
function passagesForReport(source: string): string {
  return source
    .trim()
    .replace(/^#{1,2}\s+/gm, "### ")
    .trim();
}

/**
 * If the written report left passages out, append the full diarization
 * inside the narrative section of the chosen plan.
 */
export function withFullDiarization(markdown: string, source: string, kind: ReportKind): string {
  const text = source.trim();
  if (!text || reportHoldsDiarization(markdown, text)) return markdown.endsWith("\n") ? markdown : `${markdown}\n`;
  const section = NARRATIVE_SECTION[kind];
  const block = `${LEAD}\n\n${passagesForReport(text)}`;
  const escaped = section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^##[ \\t]+${escaped}[ \\t]*\\n)([\\s\\S]*?)(?=^##[ \\t]|(?![\\s\\S]))`, "im");
  const next = re.test(markdown)
    ? markdown.replace(re, (_all, head: string, body: string) => `${head}${body.trimEnd()}\n\n${block}\n\n`)
    : `${markdown.trimEnd()}\n\n## ${section}\n\n${block}\n`;
  return next.endsWith("\n") ? next : `${next}\n`;
}
