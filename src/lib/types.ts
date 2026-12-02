export type DiaryEntry = {
  id: string;
  createdAt: string; // ISO
  updatedAt: string;
  title: string;
  transcript: string;
  summary?: string;
  durationMs?: number;
  /** Historical "mega" kept for existing IndexedDB rows. */
  source: "upload" | "mega";
  demoMode: boolean;
  audioMimeType?: string;
};

export type TranscribeResponse = {
  text: string;
  demoMode: boolean;
  message?: string;
  chunked?: boolean;
  parts?: number;
  method?: string;
};

export type SummarizeResponse = {
  summary: string;
  demoMode: boolean;
  message?: string;
};

export type StatusResponse = {
  whisperReady: boolean;
  llmReady: boolean;
  buildId?: string;
  product?: string;
};
