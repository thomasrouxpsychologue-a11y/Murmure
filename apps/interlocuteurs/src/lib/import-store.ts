/**
 * What this browser keeps to find unfinished imports again. Their progress
 * lives on the server.
 */

import { isHistoryId } from "./history-types";
import { parsePeople, parseSpeakerCount, parseVocabulary, type ImportOptions } from "./import-options";
import { dropSpool, protectSpools } from "./slice-store";

export type PendingImport = {
  uploadId: string;
  title: string;
  createdAt: string;
  engine: "precision" | "openai";
  options: ImportOptions;
  uploadName: string;
  uploadMime: string;
  chunkTotal: number;
  sliceBytes: number;
  size: number;
  streamed: boolean;
  /** Identifies the sliced file, so only the same file can complete an upload. */
  fingerprint: string;
  /** Copy of the file on the device. */
  spool?: string;
  /** Stopped on an error that needs the user before going on. */
  held?: boolean;
  at: number;
};

const PREFIX = "interlocuteurs.import.";
/** A little longer than the server keeps an idle import. */
const KEEP_MS = 13 * 3600 * 1000;

/** Used when localStorage refuses writes. */
const memory = new Map<string, PendingImport>();

function parse(raw: string | null): PendingImport | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Partial<PendingImport>;
    if (typeof o.uploadId !== "string" || !isHistoryId(o.uploadId)) return null;
    if (typeof o.createdAt !== "string" || Number.isNaN(Date.parse(o.createdAt))) return null;
    if (!(Number(o.chunkTotal) >= 1 && Number(o.sliceBytes) > 0 && Number(o.size) > 0)) return null;
    const opts = (o.options ?? {}) as ImportOptions;
    const speakerCount = parseSpeakerCount(opts.speakerCount);
    const people = parsePeople(Array.isArray(opts.people) ? opts.people : []);
    return {
      uploadId: o.uploadId,
      title: String(o.title || "Diarisation").slice(0, 300),
      createdAt: o.createdAt,
      engine: o.engine === "precision" ? "precision" : "openai",
      options: {
        ...(speakerCount ? { speakerCount } : {}),
        vocabulary: Array.isArray(opts.vocabulary) ? parseVocabulary(opts.vocabulary.join(",")) : [],
        ...(people.length ? { people, peopleInOrder: Boolean(opts.peopleInOrder) } : {}),
        ...(opts.speakerLock && speakerCount ? { speakerLock: true } : {}),
      },
      uploadName: String(o.uploadName || "audio.bin"),
      uploadMime: String(o.uploadMime || ""),
      chunkTotal: Number(o.chunkTotal),
      sliceBytes: Number(o.sliceBytes),
      size: Number(o.size),
      streamed: Boolean(o.streamed),
      fingerprint: String(o.fingerprint || ""),
      ...(typeof o.spool === "string" ? { spool: o.spool } : {}),
      ...(o.held ? { held: true } : {}),
      at: Number(o.at) || 0,
    };
  } catch {
    return null;
  }
}

export function rememberImport(job: PendingImport): void {
  const next = { ...job, at: Date.now() };
  try {
    localStorage.setItem(PREFIX + job.uploadId, JSON.stringify(next));
    memory.delete(job.uploadId);
  } catch {
    memory.set(job.uploadId, next);
  }
}

export function pendingImport(uploadId: string): PendingImport | null {
  const kept = memory.get(uploadId);
  if (kept) return kept;
  try {
    return parse(localStorage.getItem(PREFIX + uploadId));
  } catch {
    return null;
  }
}

/** Unfinished imports of this browser, the latest first. */
export function pendingImports(): PendingImport[] {
  const all = new Map(memory);
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith(PREFIX)) continue;
      const job = parse(localStorage.getItem(k));
      if (job && !all.has(job.uploadId)) all.set(job.uploadId, job);
    }
  } catch {
    /* storage unavailable */
  }
  const list = [...all.values()];
  for (const j of list) if (Date.now() - j.at > KEEP_MS) forgetImport(j.uploadId);
  return list.filter((j) => Date.now() - j.at <= KEEP_MS).sort((a, b) => b.at - a.at);
}

export function updateImport(uploadId: string, change: Partial<PendingImport>): void {
  const job = pendingImport(uploadId);
  if (job) rememberImport({ ...job, ...change });
}

/** Forget an import and the device copy of its file. */
export function forgetImport(uploadId: string): void {
  const job = pendingImport(uploadId);
  memory.delete(uploadId);
  try {
    localStorage.removeItem(PREFIX + uploadId);
  } catch {
    /* nothing stored */
  }
  if (job?.spool) void dropSpool(job.spool);
}

protectSpools(() => pendingImports().flatMap((j) => (j.spool ? [j.spool] : [])));

/** Size and a hash of the first, middle and last slices. */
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
