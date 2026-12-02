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
  /** Secrets MEGA_* present in the host env (not a live login). */
  megaConfigured?: boolean;
  /** Live MEGA session — only true after /api/mega/status probe succeeds. */
  megaReady?: boolean;
  megaFolderConfigured?: boolean;
  buildId?: string;
  product?: string;
};
