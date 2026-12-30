/** Turn a Markdown file of Interlocuteurs into what its handoff carries. */

import type { DiarizationResult } from "./diarization-types";
import type { BridgeContent, BridgeFile } from "./murmure-bridge";

const HEADER = /^# [^\n]*\n\n\*\*Date\*\* : [^\n]*\n\n\*\*Durée\*\* : [^\n]*\n\n\*\*Locuteurs\*\* : [^\n]*\n\n/;
const SECTION = /^##\s+(?:diarisation|narration|transcription|retranscription)\b[^\n]*$/i;

/** The transcript part of the file, without its title and details. */
export function fileBody(content: string): string {
  return content.replace(HEADER, "").trim();
}

function plain(text: string): string {
  return text
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .trim();
}

/** "Locuteur: texte" turns, as the handoff writes them. Edits in the file are kept. */
export function fileTranscript(content: string): string {
  const turns: { speaker: string | null; lines: string[] }[] = [{ speaker: null, lines: [] }];
  for (const line of fileBody(content).split("\n")) {
    if (SECTION.test(line.trim())) continue;
    const h = line.match(/^###\s+(.+?)\s*$/);
    if (h) turns.push({ speaker: plain(h[1]!), lines: [] });
    else turns[turns.length - 1]!.lines.push(line);
  }
  return turns
    .map(({ speaker, lines }) => {
      const text = plain(lines.join("\n")).replace(/\n{3,}/g, "\n\n");
      if (!text) return "";
      return speaker ? `${speaker}: ${text}` : text;
    })
    .filter(Boolean)
    .join("\n\n");
}

export function fileDiarization({ file, segments }: BridgeContent): DiarizationResult | undefined {
  if (!segments || !Array.isArray(segments.list) || !Array.isArray(segments.speakers) || !segments.list.length) return undefined;
  return {
    title: file.title,
    createdAt: file.startedAt,
    method: segments.method,
    speakers: segments.speakers.map((label, i) => ({ id: `s${i + 1}`, label })),
    segments: segments.list.map(([who, start, end, text, flags], i) => ({
      id: `g${i + 1}`,
      speakerId: `s${who + 1}`,
      start: start / 1000,
      end: end / 1000,
      text,
      ...(flags & 1 ? { overlap: true } : {}),
      ...(flags & 2 ? { shortTurn: true } : {}),
    })),
    durationSec: file.durationSec,
    rawSegmentCount: segments.list.length,
  };
}

export function isBridgeFile(f: unknown): f is BridgeFile {
  const o = f as BridgeFile | null;
  return (
    !!o &&
    typeof o.id === "string" &&
    typeof o.filename === "string" &&
    typeof o.title === "string" &&
    typeof o.startedAt === "string" &&
    !Number.isNaN(Date.parse(o.startedAt)) &&
    typeof o.durationSec === "number" &&
    Array.isArray(o.speakers)
  );
}

export function formatFileDuration(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} h ${String(m).padStart(2, "0")} min`;
  if (m > 0) return s ? `${m} min ${s} s` : `${m} min`;
  return `${s} s`;
}
