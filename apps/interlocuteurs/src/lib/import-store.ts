/**
 * What this browser keeps to find an unfinished import again: its id, and the
 * slices not yet on the server. Progress itself lives on the server.
 */

import { isHistoryId } from "./history-types";
import { parseImportSession, type ImportSession } from "./import-session";

export type PendingImport = {
  uploadId: string;
  session: ImportSession;
  uploadName: string;
  uploadMime: string;
  chunkTotal: number;
};

const KEY = "interlocuteurs.pending-import";
const DB = "interlocuteurs-import";
const STORE = "slices";

/** Used only when localStorage refuses writes. */
let memory: PendingImport | null = null;

export function rememberImport(job: PendingImport): void {
  memory = null;
  try {
    localStorage.setItem(KEY, JSON.stringify(job));
  } catch {
    memory = job;
  }
}

export function pendingImport(): PendingImport | null {
  if (memory) return memory;
  let raw: string | null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Partial<PendingImport>;
    const session = parseImportSession(o.session);
    if (!session || typeof o.uploadId !== "string" || !isHistoryId(o.uploadId)) return null;
    return {
      uploadId: o.uploadId,
      session,
      uploadName: String(o.uploadName || "audio.bin"),
      uploadMime: String(o.uploadMime || ""),
      chunkTotal: Number(o.chunkTotal) || 0,
    };
  } catch {
    return null;
  }
}

export function forgetImport(uploadId: string): void {
  if (memory?.uploadId === uploadId) memory = null;
  try {
    if (pendingImport()?.uploadId === uploadId) localStorage.removeItem(KEY);
  } catch {
    /* nothing stored */
  }
  void dropSlices(uploadId);
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("blocked"));
  });
}

async function withStore<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  if (typeof indexedDB === "undefined") return undefined;
  let db: IDBDatabase | null = null;
  try {
    db = await openDb();
    const tx = db.transaction(STORE, mode);
    const req = run(tx.objectStore(STORE));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
    return req ? req.result : undefined;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

/** Keep the slices until the server has them all. Best effort. */
export async function keepSlices(uploadId: string, parts: Blob[]): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    // Plain buffers: Safari has long been unreliable with stored Blobs.
    const slices = await Promise.all(parts.map((p) => p.arrayBuffer()));
    await withStore("readwrite", (s) => {
      s.clear();
      s.put(slices, uploadId);
    });
  } catch {
    /* the same file can be picked again */
  }
}

export async function loadSlices(uploadId: string, name: string, type: string): Promise<File[] | null> {
  const got = await withStore<ArrayBuffer[]>("readonly", (s) => s.get(uploadId));
  return got?.length ? got.map((b) => new File([b], name, { type })) : null;
}

export async function dropSlices(uploadId: string): Promise<void> {
  await withStore("readwrite", (s) => void s.delete(uploadId));
}
