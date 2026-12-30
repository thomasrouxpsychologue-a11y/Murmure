import type { DiarizationResult } from "./diarization-types";
import type { ReportKind } from "./report-templates";

export type { ReportKind };
export type { DiarizationResult };

export type DiaryEntry = {
  id: string;
  createdAt: string; // ISO
  updatedAt: string;
  title: string;
  transcript: string;
  summary?: string;
  /** Speaker-diarized Markdown ready for .md export. */
  diarizationMd?: string;
  /** Structured diarization (timeline, rename, JSON/SRT export). */
  diarization?: DiarizationResult;
  /** Chosen Markdown report model. */
  reportKind?: ReportKind;
  /** Structured compte-rendu Markdown for the chosen model. */
  reportMd?: string;
  durationMs?: number;
  /** When the session took place, as Interlocuteurs gave it. */
  recordedAt?: string;
  /** Historical "mega" kept for existing IndexedDB rows. */
  source: "upload" | "mega";
  demoMode: boolean;
  audioMimeType?: string;
};

export type DiarizeResponse = {
  markdown: string;
  demoMode: boolean;
  fallback?: boolean;
  message?: string;
};

export type ReportResponse = {
  markdown: string;
  kind: ReportKind;
  demoMode: boolean;
  fallback?: boolean;
  message?: string;
};

export type SummarizeResponse = {
  summary: string;
  demoMode: boolean;
  message?: string;
};

export type StatusResponse = {
  /** Always false in Murmure (Whisper = Interlocuteurs). Kept for older clients. */
  whisperReady: boolean;
  llmReady: boolean;
  buildId?: string;
  product?: string;
};
