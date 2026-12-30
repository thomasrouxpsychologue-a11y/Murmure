/**
 * Upload slices of large files, read only when they are sent.
 *
 * Most browsers read them from the picked file. Safari drops that file once
 * the picker is cleared, so there the bytes are first copied to the device's
 * storage (IndexedDB), which costs disk space and little memory.
 */

const DB = "interlocuteurs-slices";
const STORE = "blocks";
const BLOCK_BYTES = 4 * 1024 * 1024;
const STALE_MS = 24 * 3600 * 1000;
/** Safari sometimes leaves a storage request unanswered. */
const TX_MS = 15_000;

type Reader = (from: number, to: number) => Promise<ArrayBuffer>;
type Source = { size: number; read: Reader; blob?: Blob; drop?: () => Promise<void>; close?: () => void; spool?: string };

const sources = new WeakMap<File, { source: Source; from: number; to: number }>();

const lost = () => new Error("Lecture du fichier interrompue. Réimportez-le depuis Fichiers.");

const sliceName = (i: number) => `audio-chunk-${String(i).padStart(4, "0")}.bin`;
const inMemory = (bytes: ArrayBuffer, name: string) => new File([bytes], name, { type: "application/octet-stream" });

function lazySlices(source: Source, budget: number): File[] {
  const parts: File[] = [];
  for (let from = 0; from < source.size; from += budget) {
    const to = Math.min(source.size, from + budget);
    const name = sliceName(parts.length);
    const part = new File(source.blob ? [source.blob.slice(from, to)] : [], name, { type: "application/octet-stream" });
    sources.set(part, { source, from, to });
    parts.push(part);
    if (source.blob) continue;
    const read = async () => {
      const bytes = await source.read(from, to).catch(() => {
        throw lost();
      });
      if (bytes.byteLength !== to - from) throw lost();
      return bytes;
    };
    Object.defineProperty(part, "size", { value: to - from });
    Object.defineProperty(part, "arrayBuffer", { value: read });
  }
  return parts;
}

/** Slices read from `blob` when they are sent. */
export function slicesOfBlob(blob: Blob, budget: number): File[] {
  return lazySlices({ size: blob.size, blob, read: (a, b) => blob.slice(a, b).arrayBuffer() }, budget);
}

/** The bytes of a slice, in memory, ready to send. */
export async function loadSlice(part: File): Promise<File> {
  if (!sources.has(part)) return part;
  const bytes = await part.arrayBuffer().catch(() => {
    throw lost();
  });
  if (bytes.byteLength !== part.size) throw lost();
  return inMemory(bytes, part.name);
}

/** The same bytes in smaller slices, or null for slices held in memory. */
export function resliceLazy(parts: File[], budget: number): File[] | null {
  const first = parts[0] && sources.get(parts[0]);
  return first ? lazySlices(first.source, budget) : null;
}

/** Free the device storage behind these slices. */
export async function dropSlices(parts: File[]): Promise<void> {
  await (parts[0] && sources.get(parts[0]))?.source.drop?.().catch(() => undefined);
}

/** Name of the device copy behind these slices, to find it again after a reload. */
export function spoolOf(parts: File[]): string | undefined {
  return (parts[0] && sources.get(parts[0]))?.source.spool;
}

/** Let go of the connection to a device copy and keep its bytes. */
export function closeSlices(parts: File[]): void {
  (parts[0] && sources.get(parts[0]))?.source.close?.();
}

/* ---------- Device storage ---------- */

function within<T>(work: Promise<T>, ms = TX_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("storage timeout")), ms)))]).finally(() => clearTimeout(timer));
}

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("no storage"));
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      reject(new Error("storage timeout"));
    }, 10_000);
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => {
      clearTimeout(timer);
      if (late) req.result.close();
      else resolve(req.result);
    };
    req.onerror = () => {
      clearTimeout(timer);
      reject(req.error);
    };
  });
}

export type Spool = {
  write: (bytes: Uint8Array) => Promise<void>;
  /** Replace the first bytes. */
  patch: (head: Uint8Array) => Promise<void>;
  slices: (budget: number) => Promise<File[]>;
  drop: () => Promise<void>;
  /** Finish the copy and close it; `reopenSpool(id, size, …)` reads it again. */
  seal: () => Promise<{ id: string; size: number }>;
};

/** The copy this page made last. A page prepares one import at a time. */
let latest: (() => Promise<void>) | null = null;

let sweptAt = 0;

const range = (k: string) => IDBKeyRange.bound([k, 0], [k, Infinity]);

function connect(first: IDBDatabase) {
  let db = first;
  const tx = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> => {
    const run = () =>
      within(
        new Promise<T>((resolve, reject) => {
          const t = db.transaction(STORE, mode);
          const req = fn(t.objectStore(STORE));
          t.oncomplete = () => resolve(req ? req.result : (undefined as T));
          t.onerror = t.onabort = () => reject(t.error ?? new Error("storage"));
        }),
      );
    try {
      return await run();
    } catch (err) {
      if ((err as Error)?.name === "QuotaExceededError") throw err;
      // Safari may close the connection while the page is in the background.
      db.close();
      db = await openDb();
      return run();
    }
  };
  return { tx, close: () => db.close() };
}

function reader(c: ReturnType<typeof connect>, id: string) {
  let cached: { i: number; bytes: ArrayBuffer } | null = null;
  const block = async (i: number) => {
    if (cached?.i === i) return cached.bytes;
    const bytes = await c.tx<ArrayBuffer | undefined>("readonly", (s) => s.get([id, i]));
    if (!bytes) throw lost();
    cached = { i, bytes };
    return bytes;
  };
  const drop = async () => {
    if (latest === drop) latest = null;
    cached = null;
    try {
      await c.tx("readwrite", (s) => void s.delete(range(id)));
    } finally {
      c.close();
    }
  };
  const read: Reader = async (from, to) => {
    const out = new Uint8Array(to - from);
    for (let at = from; at < to; ) {
      const i = Math.floor(at / BLOCK_BYTES);
      const b = new Uint8Array(await block(i));
      const o = at - i * BLOCK_BYTES;
      const n = Math.min(b.length - o, to - at);
      if (n <= 0) throw lost();
      out.set(b.subarray(o, o + n), at - from);
      at += n;
    }
    return out.buffer;
  };
  const close = () => {
    cached = null;
    c.close();
  };
  return { block, drop, read, close };
}

/** Copies that unfinished imports still need. */
const owners: (() => string[])[] = [];
const inUse = () => owners.flatMap((ids) => ids());
export function protectSpools(ids: () => string[]) {
  owners.push(ids);
}

/** The slices of a copy made before the page was reloaded, or null when it is gone. */
export async function reopenSpool(id: string, size: number, budget: number): Promise<File[] | null> {
  try {
    const c = connect(await openDb());
    const r = reader(c, id);
    try {
      await r.read(Math.max(0, size - 1), size);
    } catch {
      c.close();
      return null;
    }
    return lazySlices({ size, read: r.read, drop: r.drop, close: r.close, spool: id }, budget);
  } catch {
    return null;
  }
}

export async function dropSpool(id: string): Promise<void> {
  try {
    const c = connect(await openDb());
    await reader(c, id).drop();
  } catch {
    /* removed later as stale */
  }
}

/** Copy slices held in memory or read from the picked file to the device, so a reload finds them. */
export async function keepOnDevice(parts: File[]): Promise<string | undefined> {
  const known = spoolOf(parts);
  if (known) return known;
  let spool: Spool | null = null;
  try {
    spool = await openSpool(parts.reduce((n, p) => n + p.size, 0), true);
    for (const p of parts) await spool.write(new Uint8Array(await p.arrayBuffer()));
    return spoolOf(await spool.slices(parts[0]!.size));
  } catch {
    await spool?.drop().catch(() => undefined);
    return undefined;
  }
}

/** Open a temporary copy on the device. Rejects when there is no room for `size` bytes. */
export async function openSpool(size: number, aside = false): Promise<Spool> {
  if (!aside) await latest?.().catch(() => undefined);
  const est = await within(Promise.resolve(navigator.storage?.estimate?.()), 3_000).catch(() => undefined);
  if (est?.quota && est.quota - (est.usage ?? 0) < size) throw new Error("storage full");
  const c = connect(await openDb());
  const tx = c.tx;
  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  // A waiting list opens many copies in a row; one sweep a minute is enough for them.
  if (!aside || Date.now() - sweptAt > 60_000) {
    sweptAt = Date.now();
    const keys = await tx<IDBValidKey[]>("readonly", (s) => s.getAllKeys());
    const kept = new Set(inUse());
    for (const k of new Set(keys.map((key) => String((key as IDBValidKey[])[0])))) {
      if (Date.now() - parseInt(k, 10) > STALE_MS && !kept.has(k)) await tx("readwrite", (s) => void s.delete(range(k)));
    }
  }

  let count = 0;
  let total = 0;
  let cur = new Uint8Array(BLOCK_BYTES);
  let fill = 0;
  const flush = async () => {
    if (!fill) return;
    const bytes = cur.buffer.slice(0, fill) as ArrayBuffer;
    await tx("readwrite", (s) => s.put(bytes, [id, count]));
    count++;
    fill = 0;
  };
  const { block, drop, read, close } = reader(c, id);
  if (!aside) latest = async () => (inUse().includes(id) ? undefined : drop());
  return {
    write: async (bytes) => {
      for (let p = 0; p < bytes.length; ) {
        const n = Math.min(BLOCK_BYTES - fill, bytes.length - p);
        cur.set(bytes.subarray(p, p + n), fill);
        fill += n;
        p += n;
        total += n;
        if (fill === BLOCK_BYTES) await flush();
      }
    },
    patch: async (head) => {
      await flush();
      const b = await block(0);
      new Uint8Array(b).set(head);
      await tx("readwrite", (s) => s.put(b, [id, 0]));
    },
    slices: async (budget) => {
      await flush();
      cur = new Uint8Array(0);
      return lazySlices({ size: total, read, drop, close, spool: id }, budget);
    },
    seal: async () => {
      await flush();
      cur = new Uint8Array(0);
      close();
      return { id, size: total };
    },
    drop,
  };
}
