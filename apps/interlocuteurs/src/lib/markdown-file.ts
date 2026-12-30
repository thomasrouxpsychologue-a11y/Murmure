/** The Markdown file kept for each saved diarization. */

import { resultToTurns } from "./diarization-build";
import type { DiarizationResult } from "./diarization-types";
import { safeMdFileBase } from "./diarize-md";
import type { HistoryEntry } from "./history-types";

export type MarkdownFile = { filename: string; content: string };

/** The server runs in UTC; the file shows the time its reader expects. */
const TIME_ZONE = "Europe/Paris";
const MAX_LISTED_SPEAKERS = 200;
/** Above this, merging turns is too slow for a request: keep segments as they are. */
const MAX_MERGED_SEGMENTS = 20_000;

const DATE_FORMAT = new Intl.DateTimeFormat("fr-FR", { dateStyle: "full", timeStyle: "short", timeZone: TIME_ZONE });
const DAY_FORMAT = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: TIME_ZONE });

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** "1 h 05 min", "12 min 30 s", "42 s". */
export function formatDuration(sec: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} h ${String(m).padStart(2, "0")} min`;
  if (m > 0) return s ? `${m} min ${s} s` : `${m} min`;
  return `${s} s`;
}

function turnsOf(result: DiarizationResult): { speaker: string; text: string }[] {
  if (result.segments.length <= MAX_MERGED_SEGMENTS) return resultToTurns(result);
  const labelOf = new Map(result.speakers.map((s) => [s.id, s.label]));
  const turns: { id: string; speaker: string; parts: string[] }[] = [];
  for (const seg of result.segments) {
    const last = turns[turns.length - 1];
    if (last && last.id === seg.speakerId) last.parts.push(seg.text.trim());
    else turns.push({ id: seg.speakerId, speaker: labelOf.get(seg.speakerId) || "Locuteur", parts: [seg.text.trim()] });
  }
  return turns.map((t) => ({ speaker: t.speaker, text: t.parts.join(" ") }));
}

function bodyFromSegments(result: DiarizationResult): string {
  const blocks = turnsOf(result)
    .filter((t) => t.text.trim())
    .map((t) => `### ${oneLine(t.speaker) || "Locuteur"}\n\n${t.text.trim()}`);
  return ["## Diarisation", ...(blocks.length ? blocks : ["Aucun tour de parole détecté."])].join("\n\n");
}

const GENERATED_DATE = /^_(?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\s[^_\n]*\d{4}[^_\n]*_$/i;
const SECTION = /^##\s+(?:diarisation|narration|transcription|retranscription)\b/i;
const ANY_SECTION = new RegExp(SECTION.source, "im");

/** The narration without the title and date that the file's own header replaces. */
function splitNarration(markdown: string): { title: string; body: string } {
  let rest = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  let title = "";
  const heading = rest.match(/^#[ \t]+([^\n]*)(?:\n|$)/);
  if (heading) {
    title = oneLine(heading[1]!);
    rest = rest.slice(heading[0].length).trim();
    const end = rest.indexOf("\n");
    const first = (end < 0 ? rest : rest.slice(0, end)).trim();
    if (GENERATED_DATE.test(first)) rest = end < 0 ? "" : rest.slice(end).trim();
  }
  if (/^##\s+[^\n]*$/.test(rest) && SECTION.test(rest)) rest = "";
  if (rest && !ANY_SECTION.test(rest)) rest = `## Diarisation\n\n${rest}`;
  return { title, body: rest };
}

export function buildMarkdownFile(entry: Pick<HistoryEntry, "result" | "markdown">): MarkdownFile {
  const { result } = entry;
  const narration = splitNarration(entry.markdown);
  const title = (narration.title || oneLine(result.title) || "Diarisation").slice(0, 300);
  const date = new Date(result.createdAt);
  const valid = !Number.isNaN(date.getTime());

  const labels = result.speakers.slice(0, MAX_LISTED_SPEAKERS).map((s) => oneLine(s.label) || "Locuteur");
  const extra = result.speakers.length - labels.length;
  const speakers = labels.length ? labels.join(", ") + (extra > 0 ? ` et ${extra} autres` : "") : "aucun";

  const header = [
    `# ${title}`,
    `**Date** : ${valid ? DATE_FORMAT.format(date) : "inconnue"}`,
    `**Durée** : ${formatDuration(result.durationSec)}`,
    `**Locuteurs** : ${speakers}`,
  ];
  const body = narration.body || bodyFromSegments(result);
  const base = safeMdFileBase(title).replace(/^\.+/, "") || "diarisation";
  return {
    filename: `${valid ? `${DAY_FORMAT.format(date)}_` : ""}${base}.md`,
    content: `${header.join("\n\n")}\n\n${body}\n`.replace(/\u0000/g, ""),
  };
}
