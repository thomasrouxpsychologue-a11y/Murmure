/** What an import needs to carry on later, kept on the server with its progress. */

import { parseSpeakerCount, parseVocabulary, type ImportOptions } from "./import-options";

export type ImportSession = {
  title: string;
  createdAt: string;
  engine: "precision" | "openai";
  options: ImportOptions;
  /** Identifies the sliced file, so only the same file can complete an upload. */
  fingerprint: string;
};

/** One finished transcription request of an import. */
export type FinishedPart = { engine: "precision" | "openai"; index: number; subTotal: number; subIndex: number };

export type ImportState = {
  uploadId: string;
  session: ImportSession;
  uploadName: string;
  uploadMime: string;
  chunkTotal: number;
  /** Slices received while the upload is incomplete. */
  staged: number[];
  uploaded: boolean;
  finished: FinishedPart[];
  /** Requests still being transcribed for an earlier run. */
  active: FinishedPart[];
  /** The result already reached the history. */
  saved: boolean;
};

export function parseImportSession(raw: unknown): ImportSession | null {
  let v = raw;
  if (typeof v === "string") {
    if (!v || v.length > 8_000) return null;
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.title !== "string" || typeof o.createdAt !== "string" || Number.isNaN(Date.parse(o.createdAt))) return null;
  const opts = (o.options && typeof o.options === "object" ? o.options : {}) as Record<string, unknown>;
  const speakerCount = parseSpeakerCount(typeof opts.speakerCount === "number" ? opts.speakerCount : undefined);
  const vocabulary = Array.isArray(opts.vocabulary) ? parseVocabulary(opts.vocabulary.filter((t) => typeof t === "string").join(",")) : [];
  return {
    title: o.title.replace(/\u0000/g, "").trim().slice(0, 300) || "Diarisation",
    createdAt: new Date(o.createdAt).toISOString(),
    engine: o.engine === "precision" ? "precision" : "openai",
    options: { ...(speakerCount ? { speakerCount } : {}), ...(vocabulary.length ? { vocabulary } : {}) },
    fingerprint: typeof o.fingerprint === "string" ? o.fingerprint.slice(0, 100) : "",
  };
}

/** Size and a hash of samples from the first and last slices. */
export async function fingerprintOf(parts: Blob[]): Promise<string> {
  const size = parts.reduce((n, p) => n + p.size, 0);
  let h = 0x811c9dc5;
  for (const p of new Set([parts[0], parts[Math.floor(parts.length / 2)], parts[parts.length - 1]])) {
    if (!p) continue;
    const bytes = new Uint8Array(await p.arrayBuffer());
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i]!, 0x01000193);
  }
  return `${size}-${parts.length}-${(h >>> 0).toString(16)}`;
}

/** The split an earlier run had reached for one part, so its finished pieces are reused. */
export function finishedSplit(finished: FinishedPart[], index: number): number {
  return finished.reduce((n, f) => (f.index === index ? Math.max(n, f.subTotal) : n), 1);
}

/** Parts whose every piece is finished. */
export function countFinished(finished: FinishedPart[]): number {
  const indices = new Set(finished.map((f) => f.index));
  let n = 0;
  for (const i of indices) {
    const split = finishedSplit(finished, i);
    const got = new Set(finished.filter((f) => f.index === i && f.subTotal === split).map((f) => f.subIndex));
    if (got.size >= split) n++;
  }
  return n;
}
