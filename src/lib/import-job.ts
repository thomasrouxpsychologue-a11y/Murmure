/**
 * Persist in-progress multi-part transcription so a lock / background
 * / reload does not wipe completed parts.
 *
 * Safari iOS: never getAll() part buffers on page load — that OOMs WebKit
 * ("Un problème récurrent est survenu"). Peek metadata only; load remaining
 * parts by key, and only when the user resumes. All IDB helpers should be
 * called behind withIdbTimeout from the UI so a wedged DB can't freeze import.
 *
 * Also: never persist part ArrayBuffers on Apple WebKit, and never scan
 * PART_STORE with getAllKeys during boot heal — leftover WAV chunks from a
 * crashed tab tip Safari into the recurrent crash dialog on the next open.
 */

import { isAppleWebKit } from "./audio-file";
import type { DiaryEntry } from "./types";

const DB_NAME = "murmure-diary";
const DB_VERSION = 3;
const JOB_STORE = "importJobs";
const PART_STORE = "importParts";
const ENTRY_STORE = "entries";
const SETTINGS_STORE = "settings";

/** Skip persisting part blobs above this total — metadata only (Safari RAM). */
const PERSIST_PARTS_MAX_BYTES = 16 * 1024 * 1024;
/** Safety cap when deleting parts by known index (no getAllKeys). */
const CLEAR_PART_INDEX_CAP = 512;

export type PersistedImportJob = {
  id: string;
  fileName: string;
  createdAt: string;
  updatedAt: string;
  texts: string[];
  nextIndex: number;
  totalParts: number;
  demoMode?: boolean;
  demoMessage?: string;
  durationMs?: number;
  source: "upload";
  /** True when part buffers were not written (large job / Safari). */
  partsSkipped?: boolean;
};

type PartRow = {
  key: string;
  jobId: string;
  index: number;
  name: string;
  type: string;
  buffer: ArrayBuffer;
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(ENTRY_STORE)) {
        const store = db.createObjectStore(ENTRY_STORE, { keyPath: "id" });
        store.createIndex("createdAt", "createdAt", { unique: false });
      }
      if (!db.objectStoreNames.contains(SETTINGS_STORE)) {
        db.createObjectStore(SETTINGS_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(JOB_STORE)) {
        db.createObjectStore(JOB_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(PART_STORE)) {
        db.createObjectStore(PART_STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function partKey(jobId: string, index: number): string {
  return `${jobId}:${index}`;
}

async function partExists(jobId: string, index: number): Promise<boolean> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PART_STORE, "readonly");
    const req = tx.objectStore(PART_STORE).getKey(partKey(jobId, index));
    req.onsuccess = () => resolve(req.result !== undefined);
    req.onerror = () => reject(req.error);
  });
}

export async function saveImportJob(
  job: PersistedImportJob,
  parts: File[],
): Promise<void> {
  const totalBytes = parts.reduce((n, p) => n + (p.size || 0), 0);
  // Safari: never write audio buffers to IDB — mid-session resume uses RAM only.
  const skipParts =
    Boolean(job.partsSkipped) ||
    isAppleWebKit() ||
    totalBytes > PERSIST_PARTS_MAX_BYTES;

  const db = await openDb();

  // Metadata first — never block transcription if blob persist fails.
  {
    const tx = db.transaction(JOB_STORE, "readwrite");
    tx.objectStore(JOB_STORE).put({
      ...job,
      partsSkipped: skipParts || undefined,
      totalParts: parts.length,
    });
    await txDone(tx);
  }

  if (skipParts) return;

  // One part at a time (avoid Promise.all of every ArrayBuffer — Safari OOM).
  for (let i = 0; i < parts.length; i++) {
    const file = parts[i]!;
    const buffer = await file.arrayBuffer();
    const tx = db.transaction(PART_STORE, "readwrite");
    tx.objectStore(PART_STORE).put({
      key: partKey(job.id, i),
      jobId: job.id,
      index: i,
      name: file.name,
      type: file.type || "application/octet-stream",
      buffer,
    });
    await txDone(tx);
  }
}

export async function updateImportJobProgress(
  jobId: string,
  patch: Partial<
    Pick<
      PersistedImportJob,
      "texts" | "nextIndex" | "demoMode" | "demoMessage" | "updatedAt"
    >
  >,
): Promise<void> {
  const db = await openDb();
  const existing = await new Promise<PersistedImportJob | undefined>(
    (resolve, reject) => {
      const tx = db.transaction(JOB_STORE, "readonly");
      const req = tx.objectStore(JOB_STORE).get(jobId);
      req.onsuccess = () => resolve(req.result as PersistedImportJob | undefined);
      req.onerror = () => reject(req.error);
    },
  );
  if (!existing) return;
  const nextIndex = patch.nextIndex ?? existing.nextIndex;
  const tx = db.transaction([JOB_STORE, PART_STORE], "readwrite");
  tx.objectStore(JOB_STORE).put({
    ...existing,
    ...patch,
    updatedAt: patch.updatedAt ?? new Date().toISOString(),
  });
  const partStore = tx.objectStore(PART_STORE);
  for (let i = 0; i < nextIndex; i++) {
    partStore.delete(partKey(jobId, i));
  }
  await txDone(tx);
}

/**
 * Metadata only. Auto-clears corrupt / unresumable jobs so the fil stays usable.
 * Never materializes part buffers. Prefer clearAllImportJobs on Safari boot.
 */
export async function peekActiveImportJob(): Promise<PersistedImportJob | null> {
  const db = await openDb();
  const jobs = await new Promise<PersistedImportJob[]>((resolve, reject) => {
    const tx = db.transaction(JOB_STORE, "readonly");
    const req = tx.objectStore(JOB_STORE).getAll();
    req.onsuccess = () => resolve((req.result as PersistedImportJob[]) || []);
    req.onerror = () => reject(req.error);
  });
  if (!jobs.length) return null;
  const job = jobs
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]!;
  const partCap = Math.min(
    CLEAR_PART_INDEX_CAP,
    Math.max(0, job.totalParts || 0) + 8,
  );
  const ageMs = Date.now() - Date.parse(job.updatedAt || job.createdAt);
  if (!Number.isFinite(ageMs) || ageMs > 6 * 60 * 60 * 1000) {
    await clearImportJob(job.id, partCap);
    return null;
  }
  if (job.nextIndex >= job.totalParts) {
    await clearImportJob(job.id, partCap);
    return null;
  }
  // Parts were never persisted (large job / Safari) — cannot cold-resume; clear.
  if (job.partsSkipped) {
    await clearImportJob(job.id, partCap);
    return null;
  }
  // Heal: next part missing → clear so import isn't stuck behind a dead resume.
  try {
    const ok = await partExists(job.id, job.nextIndex);
    if (!ok) {
      await clearImportJob(job.id, partCap);
      return null;
    }
  } catch {
    await clearImportJob(job.id, partCap).catch(() => undefined);
    return null;
  }
  return job;
}

/**
 * Load only remaining parts (fromIndex…), one key at a time.
 */
export async function loadImportJobParts(
  jobId: string,
  totalParts: number,
  fromIndex = 0,
): Promise<File[]> {
  const db = await openDb();
  const parts: File[] = [];
  const start = Math.max(0, fromIndex);

  for (let i = start; i < totalParts; i++) {
    const row = await new Promise<PartRow | undefined>((resolve, reject) => {
      const tx = db.transaction(PART_STORE, "readonly");
      const req = tx.objectStore(PART_STORE).get(partKey(jobId, i));
      req.onsuccess = () => resolve(req.result as PartRow | undefined);
      req.onerror = () => reject(req.error);
    });
    if (!row?.buffer) {
      throw new Error(
        "Partie audio manquante pour la reprise. Recommencez l’import.",
      );
    }
    parts.push(
      new File([row.buffer], row.name, {
        type: row.type || "application/octet-stream",
      }),
    );
  }
  return parts;
}

/** @deprecated Prefer peek + loadImportJobParts. */
export async function loadActiveImportJob(): Promise<{
  job: PersistedImportJob;
  parts: File[];
} | null> {
  const job = await peekActiveImportJob();
  if (!job) return null;
  const remaining = await loadImportJobParts(
    job.id,
    job.totalParts,
    job.nextIndex,
  );
  return { job, parts: remaining };
}

/**
 * Delete job + parts by known indices only — never getAllKeys on PART_STORE
 * (Safari can OOM while scanning a store full of WAV ArrayBuffers).
 */
export async function clearImportJob(
  jobId: string,
  totalParts = CLEAR_PART_INDEX_CAP,
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([JOB_STORE, PART_STORE], "readwrite");
  tx.objectStore(JOB_STORE).delete(jobId);
  const partStore = tx.objectStore(PART_STORE);
  const n = Math.min(
    CLEAR_PART_INDEX_CAP,
    Math.max(0, totalParts) || CLEAR_PART_INDEX_CAP,
  );
  for (let i = 0; i < n; i++) {
    partStore.delete(partKey(jobId, i));
  }
  await txDone(tx);
}

/** Drop all import metadata + part blobs without reading values (Safari-safe). */
export async function clearAllImportJobs(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([JOB_STORE, PART_STORE], "readwrite");
  tx.objectStore(JOB_STORE).clear();
  tx.objectStore(PART_STORE).clear();
  await txDone(tx);
}

export type { DiaryEntry };
