import type { DiaryEntry } from "./types";

const DB_NAME = "murmure-diary";
const DB_VERSION = 2;
const STORE = "entries";
const SETTINGS_STORE = "settings";
const MEGA_SETTINGS_KEY = "mega-creds";

export type MegaLocalCreds = {
  email: string;
  password: string;
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "id" });
        store.createIndex("createdAt", "createdAt", { unique: false });
      }
      if (!db.objectStoreNames.contains(SETTINGS_STORE)) {
        db.createObjectStore(SETTINGS_STORE, { keyPath: "id" });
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

export async function listEntries(): Promise<DiaryEntry[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => {
      const rows = (req.result as DiaryEntry[]).slice().sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      );
      resolve(rows);
    };
    req.onerror = () => reject(req.error ?? new Error("listEntries failed"));
  });
}

export async function getEntry(id: string): Promise<DiaryEntry | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).get(id);
    req.onsuccess = () => resolve(req.result as DiaryEntry | undefined);
    req.onerror = () => reject(req.error ?? new Error("getEntry failed"));
  });
}

export async function saveEntry(entry: DiaryEntry): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, "readwrite");
  tx.objectStore(STORE).put(entry);
  await txDone(tx);
}

export async function deleteEntry(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, "readwrite");
  tx.objectStore(STORE).delete(id);
  await txDone(tx);
}

/** Replace all journal entries (used after MEGA restore). */
export async function replaceAllEntries(entries: DiaryEntry[]): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, "readwrite");
  const store = tx.objectStore(STORE);
  store.clear();
  for (const entry of entries) {
    store.put(entry);
  }
  await txDone(tx);
}

export function searchEntries(entries: DiaryEntry[], query: string): DiaryEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return entries;
  return entries.filter((e) => {
    const hay = `${e.title}\n${e.transcript}\n${e.summary ?? ""}`.toLowerCase();
    return hay.includes(q);
  });
}

export function groupByDay(entries: DiaryEntry[]): { dayKey: string; label: string; items: DiaryEntry[] }[] {
  const map = new Map<string, DiaryEntry[]>();
  for (const e of entries) {
    const d = new Date(e.createdAt);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const list = map.get(key) ?? [];
    list.push(e);
    map.set(key, list);
  }
  const fmt = new Intl.DateTimeFormat("fr-FR", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  return [...map.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([dayKey, items]) => ({
      dayKey,
      label: fmt.format(new Date(`${dayKey}T12:00:00`)),
      items,
    }));
}

export function defaultTitle(date = new Date()): string {
  const time = new Intl.DateTimeFormat("fr-FR", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  return `Note du ${time}`;
}

/** MEGA e-mail/mdp enregistrés sur cet appareil uniquement (pas dans le chat). */
export async function getMegaLocalCreds(): Promise<MegaLocalCreds | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SETTINGS_STORE, "readonly");
    const req = tx.objectStore(SETTINGS_STORE).get(MEGA_SETTINGS_KEY);
    req.onsuccess = () => {
      const row = req.result as { id: string; email?: string; password?: string } | undefined;
      if (!row?.email?.trim() || !row?.password?.trim()) {
        resolve(null);
        return;
      }
      resolve({ email: row.email.trim(), password: row.password });
    };
    req.onerror = () => reject(req.error ?? new Error("getMegaLocalCreds failed"));
  });
}

export async function saveMegaLocalCreds(creds: MegaLocalCreds): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(SETTINGS_STORE, "readwrite");
  tx.objectStore(SETTINGS_STORE).put({
    id: MEGA_SETTINGS_KEY,
    email: creds.email.trim(),
    password: creds.password,
  });
  await txDone(tx);
}

export async function clearMegaLocalCreds(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(SETTINGS_STORE, "readwrite");
  tx.objectStore(SETTINGS_STORE).delete(MEGA_SETTINGS_KEY);
  await txDone(tx);
}
