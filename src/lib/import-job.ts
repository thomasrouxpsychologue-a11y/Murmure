/**
 * Persist in-progress multi-part transcription so a lock / background
 * / reload does not wipe completed parts.
 *
 * Safari iOS: never getAll() part buffers on page load — that OOMs WebKit
 * ("Un problème récurrent est survenu"). Peek metadata only; load remaining
 * parts by key, and only when the user resumes.
 */

import type { DiaryEntry } from "./types";

const DB_NAME = "murmure-diary";
const DB_VERSION = 3;
const JOB_STORE = "importJobs";
const PART_STORE = "importParts";
const ENTRY_STORE = "entries";
const SETTINGS_STORE = "settings";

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

export async function saveImportJob(
  job: PersistedImportJob,
  parts: File[],
): Promise<void> {
  // Read buffers BEFORE opening the IDB transaction (await would auto-commit).
  const prepared = await Promise.all(
    parts.map(async (file, i) => ({
      key: partKey(job.id, i),
      jobId: job.id,
      index: i,
      name: file.name,
      type: file.type || "application/octet-stream",
      buffer: await file.arrayBuffer(),
    })),
  );
  const db = await openDb();
  const tx = db.transaction([JOB_STORE, PART_STORE], "readwrite");
  tx.objectStore(JOB_STORE).put(job);
  const partStore = tx.objectStore(PART_STORE);
  for (const row of prepared) {
    partStore.put(row);
  }
  await txDone(tx);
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
  // Drop finished part buffers so a later resume stays small (Safari RAM).
  const partStore = tx.objectStore(PART_STORE);
  for (let i = 0; i < nextIndex; i++) {
    partStore.delete(partKey(jobId, i));
  }
  await txDone(tx);
}

/** Metadata only — safe on Safari cold start (no audio buffers). */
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
  const ageMs = Date.now() - Date.parse(job.updatedAt || job.createdAt);
  if (!Number.isFinite(ageMs) || ageMs > 6 * 60 * 60 * 1000) {
    await clearImportJob(job.id);
    return null;
  }
  if (job.nextIndex >= job.totalParts) {
    await clearImportJob(job.id);
    return null;
  }
  return job;
}

/**
 * Load only remaining parts (fromIndex…), one key at a time.
 * Never getAll() the part store — that crashes Safari on large jobs.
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

/** @deprecated Prefer peek + loadImportJobParts — kept for callers. */
export async function loadActiveImportJob(): Promise<{
  job: PersistedImportJob;
  parts: File[];
} | null> {
  const job = await peekActiveImportJob();
  if (!job) return null;
  // Only remaining parts — completed ones may already be deleted.
  const remaining = await loadImportJobParts(
    job.id,
    job.totalParts,
    job.nextIndex,
  );
  // Pad with empty placeholders so indices align with runTranscriptionJob
  // when startIndex = job.nextIndex (we pass only remaining + startIndex 0
  // relative — see AppShell resume).
  return { job, parts: remaining };
}

export async function clearImportJob(jobId: string): Promise<void> {
  const db = await openDb();
  // Keys only — never load ArrayBuffers just to delete (Safari OOM).
  const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
    const tx = db.transaction(PART_STORE, "readonly");
    const req = tx.objectStore(PART_STORE).getAllKeys();
    req.onsuccess = () => resolve((req.result as IDBValidKey[]) || []);
    req.onerror = () => reject(req.error);
  });
  const prefix = `${jobId}:`;
  const tx = db.transaction([JOB_STORE, PART_STORE], "readwrite");
  tx.objectStore(JOB_STORE).delete(jobId);
  const partStore = tx.objectStore(PART_STORE);
  for (const key of keys) {
    if (typeof key === "string" && key.startsWith(prefix)) {
      partStore.delete(key);
    }
  }
  await txDone(tx);
}

export async function clearAllImportJobs(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([JOB_STORE, PART_STORE], "readwrite");
  tx.objectStore(JOB_STORE).clear();
  tx.objectStore(PART_STORE).clear();
  await txDone(tx);
}

/** Keep storage.ts DB upgrade in sync — entries still live in same DB. */
export type { DiaryEntry };
