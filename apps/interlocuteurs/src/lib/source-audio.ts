/**
 * Original recording kept on the device so a finished diarization can be
 * cut again. The server drops staged audio once the result is saved.
 */

const DB = "interlocuteurs-source";
const STORE = "audio";
const KEEP = 4;
/** Same ceiling as a staged import: longer recordings are chosen again. */
export const SOURCE_KEEP_BYTES = 256 * 1024 * 1024;

type Row = { id: string; name: string; type: string; blob: Blob; at: number };

let memory: { id: string | null; file: File } | null = null;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Stockage audio indisponible."));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Stockage audio indisponible."));
    tx.onabort = () => reject(tx.error ?? new Error("Stockage audio indisponible."));
  });
}

/** Remember the file of the import now running. Empty Plaud stubs are ignored. */
export function holdSourceFile(file: File) {
  if (file.size > 0 && file.size <= SOURCE_KEEP_BYTES) memory = { id: null, file };
}

export function heldSourceFile(): File | null {
  return memory?.file ?? null;
}

async function prune(db: IDBDatabase) {
  const rows = await new Promise<Row[]>((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).getAll();
    req.onsuccess = () => resolve((req.result as Row[]) ?? []);
    req.onerror = () => reject(req.error);
  });
  rows.sort((a, b) => b.at - a.at);
  const drop = rows.slice(KEEP);
  if (!drop.length) return;
  const tx = db.transaction(STORE, "readwrite");
  for (const row of drop) tx.objectStore(STORE).delete(row.id);
  await txDone(tx);
}

/** Attach the held file to a history entry. */
export async function bindSourceFile(id: string, file = memory?.file ?? null): Promise<void> {
  if (!file || file.size <= 0 || file.size > SOURCE_KEEP_BYTES) return;
  memory = { id, file };
  if (typeof indexedDB === "undefined") return;
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put({ id, name: file.name, type: file.type, blob: file, at: Date.now() } satisfies Row);
    await txDone(tx);
    await prune(db);
    db.close();
  } catch {
    /* The file stays in memory for this page. */
  }
}

async function readStored(id: string): Promise<File | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const db = await openDb();
    const row = await new Promise<Row | undefined>((resolve, reject) => {
      const req = db.transaction(STORE).objectStore(STORE).get(id);
      req.onsuccess = () => resolve(req.result as Row | undefined);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (!row) return null;
    const file = new File([row.blob], row.name, { type: row.type });
    memory = { id, file };
    return file;
  } catch {
    return null;
  }
}

export async function loadSourceFile(id: string): Promise<File | null> {
  if (memory?.file && (memory.id === id || memory.id == null)) return memory.file;
  return readStored(id);
}

/** Put back the recording of a diarization after a part resume is cancelled. */
export async function restoreSourceFile(id: string): Promise<void> {
  await readStored(id);
}
