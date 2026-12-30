/** Diarization history shared by the browser and /api/history. */

import { CLIENT_UPLOAD_BYTES } from "./audio-limits";
import type { DiarizationResult } from "./diarization-types";

/** One write request carries at most one audio-sized slice. */
export const HISTORY_WRITE_BYTES = CLIENT_UPLOAD_BYTES;
/** One read response carries this many bytes, base64-encoded. */
export const HISTORY_READ_BYTES = 128 * 1024;
/** Largest stored entry (an hour of speech is about 0.5 MiB). */
export const HISTORY_MAX_BYTES = 32 * 1024 * 1024;
export const HISTORY_MAX_CHUNKS = 1024;
export const HISTORY_PAGE_SIZE = 50;

export type HistoryEntry = {
  id: string;
  result: DiarizationResult;
  markdown: string;
  precision: boolean;
  /** Upload slices of the original import, shown in the result summary. */
  uploadParts: number;
};

export type HistorySummary = {
  id: string;
  title: string;
  startedAt: string;
  method: string;
  precision: boolean;
  durationSec: number;
  speakers: string[];
  speakerCount: number;
  segmentCount: number;
  updatedAt: string;
};

/** A saved Markdown file, without its content. */
export type MarkdownSummary = {
  id: string;
  filename: string;
  title: string;
  startedAt: string;
  durationSec: number;
  speakers: string[];
  speakerCount: number;
  size: number;
  updatedAt: string;
};

export function isHistoryId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{8,80}$/.test(id);
}

export function newHistoryId(prefix = "dia"): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

/** Summary line under a result title. */
export function resultMeta(entry: Pick<HistoryEntry, "result" | "precision" | "uploadParts">, hidePrecision = false): string {
  const { result, precision, uploadParts } = entry;
  const overlaps = result.segments.filter((s) => s.overlap).length;
  const shortTurns = result.segments.filter((s) => s.shortTurn).length;
  const showEngine = !(hidePrecision && precision);
  return [
    `${result.segments.length} segments`,
    uploadParts > 1 ? `${uploadParts} parties` : null,
    overlaps ? `${overlaps} chevauchements` : null,
    shortTurns ? `${shortTurns} tours courts` : null,
    showEngine ? result.method || null : null,
    showEngine ? (precision ? "précision pyannote" : "OpenAI") : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
