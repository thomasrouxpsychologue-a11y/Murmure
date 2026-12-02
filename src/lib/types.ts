export type DiaryEntry = {
  id: string;
  createdAt: string; // ISO
  updatedAt: string;
  title: string;
  transcript: string;
  summary?: string;
  durationMs?: number;
  source: "upload" | "mega";
  demoMode: boolean;
  audioMimeType?: string;
};

export type TranscribeResponse = {
  text: string;
  demoMode: boolean;
  message?: string;
};

export type SummarizeResponse = {
  summary: string;
  demoMode: boolean;
  message?: string;
};

export type StatusResponse = {
  whisperReady: boolean;
  llmReady: boolean;
  megaReady?: boolean;
  megaFolderConfigured?: boolean;
  buildId?: string;
  product?: string;
};
