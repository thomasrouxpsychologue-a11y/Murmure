/** A piece handed from /decoupe to an import page during in-app navigation. */

export type ImportSurface = "mobile" | "ipad" | "desktop";

export type ResumeHint = {
  speakerCount: number;
  people: string[];
};

let pending: File | null = null;
let resume: ResumeHint | null = null;

export function handOffPiece(file: File, hint?: ResumeHint) {
  pending = file;
  resume = hint ?? null;
}

export function hasPendingPiece(): boolean {
  return pending !== null;
}

export function takePendingPiece(): File | null {
  const f = pending;
  pending = null;
  return f;
}

export function takePendingResume(): ResumeHint | null {
  const hint = resume;
  resume = null;
  return hint;
}

export function detectSurface(): ImportSurface {
  const ua = navigator.userAgent;
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return "ipad";
  return /Android|iPhone|iPod|Mobile/i.test(ua) ? "mobile" : "desktop";
}
