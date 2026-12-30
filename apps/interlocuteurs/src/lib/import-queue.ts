/**
 * Files waiting to be imported in this tab. Any number may wait; they are
 * imported one at a time, so a single import holds temporary audio on the
 * server. Waiting files stay on the device (IndexedDB) and cost little memory.
 */

import { attachSniffedMetaToPickedFile, displayTitleFromFileName, isAppleWebKit } from "./audio-file";
import { sizeCap, UPLOAD_MAX_BYTES } from "./audio-limits";
import {
  loadStored,
  NoDeviceRoom,
  prepareClientWhisperParts,
  storeForLater,
  storePrepared,
  type ClientChunkProgress,
  type ClientChunkResult,
  type StoredAudio,
} from "./client-audio-chunk";
import { isHistoryId, newHistoryId } from "./history-types";
import { parsePeople, parseSpeakerCount, parseVocabulary, type ImportOptions } from "./import-options";
import { pendingImport } from "./import-store";
import { validatePlaudAudioFile } from "./plaud-audio";
import { closeSlices, dropSlices, dropSpool, protectSpools } from "./slice-store";

export type QueueEngine = "precision" | "openai";
export type QueueSettings = { engine: QueueEngine; options: ImportOptions };

export type QueueState = "loading" | "waiting" | "running" | "paused" | "done" | "failed";

/** One file as the page shows it. */
export type QueueItem = {
  id: string;
  name: string;
  size: number;
  state: QueueState;
  /** Chosen, and not yet confirmed at the people step. */
  draft: boolean;
  detail?: string;
  uploadId?: string;
  /** A failed file whose bytes are still here. */
  retryable: boolean;
};

export type QueueHold = {
  reason: "room" | "offline" | "blocked" | "paused" | "unsaved" | "failures" | "user" | "restored";
  message: string;
};

export type QueueView = {
  items: QueueItem[];
  /** Files are being imported, or the next one is about to start. */
  active: boolean;
  hold: QueueHold | null;
  /** The user asked to stop once the current file is done. */
  stopping: boolean;
};

export type QueueOutcome =
  | { kind: "done"; uploadId: string }
  | { kind: "unsaved"; uploadId: string; message: string }
  | { kind: "paused"; uploadId: string; message: string }
  | { kind: "room"; message: string }
  | { kind: "blocked"; message: string; offline?: boolean }
  | { kind: "again" }
  | { kind: "failed"; message: string };

export type QueueRunner = {
  /** Whether the page is free to start an import. */
  idle: () => boolean;
  run: (job: { name: string; title: string; gateway: ClientChunkResult; settings: QueueSettings; onStart: (uploadId: string) => void }) => Promise<QueueOutcome>;
  resume: (uploadId: string, gateway: ClientChunkResult | null) => Promise<QueueOutcome>;
  abandon: (uploadId: string) => void;
  /** Try again to save a result; true once it is stored. */
  save: (uploadId: string) => Promise<boolean>;
};

type Audio =
  | { kind: "stored"; stored: StoredAudio }
  | { kind: "parts"; parts: ClientChunkResult; memory: number }
  | { kind: "file"; file: File };

type Entry = {
  id: string;
  name: string;
  size: number;
  state: QueueState;
  draft: boolean;
  detail?: string;
  uploadId?: string;
  settings: QueueSettings;
  audio?: Audio;
  load?: (onProgress: ClientChunkProgress) => Promise<{ name: string; audio: Audio }>;
};

const KEY = "interlocuteurs.queue.v1";
const LOCK = "interlocuteurs-queue";
/** Most that waiting files take in memory on Safari when the device offers no storage. */
export const QUEUE_MEMORY_BYTES = 128 * 1024 * 1024;
/** Waits before trying again when the server has no room or cannot be reached. */
const RETRY_MS = [30_000, 60_000, 120_000, 240_000, 300_000];
/** Failures in a row after which the list stops, in case the cause is shared by every file. */
const MAX_FAILURES = 3;

export const ROOM_MESSAGE =
  "L’espace temporaire du serveur est plein pour le moment. Vos fichiers restent en attente : l’import reprendra tout seul dès que de la place se libère.";
const RESTORED_MESSAGE = "Ces fichiers attendaient avant la fermeture de la page. Reprenez la file d’attente pour continuer.";
const STOPPED_MESSAGE = "File d’attente en pause. Les fichiers restent en attente.";

const bytesOf = (g: ClientChunkResult) => g.parts.reduce((n, p) => n + p.size, 0);
const textOf = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

function cleanOptions(raw: unknown): ImportOptions {
  const o = (raw ?? {}) as ImportOptions;
  const speakerCount = parseSpeakerCount(o.speakerCount);
  const people = parsePeople(Array.isArray(o.people) ? o.people : []);
  return {
    ...(speakerCount ? { speakerCount } : {}),
    vocabulary: Array.isArray(o.vocabulary) ? parseVocabulary(o.vocabulary.join(",")) : [],
    ...(people.length ? { people, peopleInOrder: Boolean(o.peopleInOrder) } : {}),
  };
}

type Saved = { id: string; name: string; size: number; uploadId?: string; settings: QueueSettings; stored: StoredAudio };

function readSaved(): Saved[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]") as Partial<Saved>[];
    if (!Array.isArray(list)) return [];
    return list.flatMap((e): Saved[] => {
      const s = e?.stored;
      if (!e || typeof e.id !== "string" || !s || typeof s.spool !== "string" || !(Number(s.size) > 0)) return [];
      return [
        {
          id: e.id,
          name: String(e.name || "audio"),
          size: Number(e.size) || Number(s.size),
          ...(typeof e.uploadId === "string" && isHistoryId(e.uploadId) ? { uploadId: e.uploadId } : {}),
          settings: { engine: e.settings?.engine === "precision" ? "precision" : "openai", options: cleanOptions(e.settings?.options) },
          stored: { uploadName: String(s.uploadName || "audio.bin"), uploadMime: String(s.uploadMime || ""), size: Number(s.size), spool: s.spool, ...(s.streamed ? { streamed: true } : {}) },
        },
      ];
    });
  } catch {
    return [];
  }
}

const live: ImportQueue[] = [];
protectSpools(() => [...readSaved().map((e) => e.stored.spool), ...live.flatMap((q) => q.spools())]);

const EMPTY: QueueView = { items: [], active: false, hold: null, stopping: false };

export class ImportQueue {
  private entries: Entry[] = [];
  private view: QueueView = EMPTY;
  private listeners = new Set<() => void>();
  private runner: QueueRunner | null = null;
  private active = false;
  private hold: QueueHold | null = null;
  private stopping = false;
  private driving = false;
  private loading = false;
  private failures = 0;
  private retries = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private unsaved: string | null = null;
  private persist = false;
  private restored: Promise<void> | null = null;

  constructor(private readonly retryMs: number[] = RETRY_MS) {
    live.push(this);
  }

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  };
  snapshot = () => this.view;
  static serverSnapshot = () => EMPTY;

  spools(): string[] {
    return this.entries.flatMap((e) => (e.audio?.kind === "stored" ? [e.audio.stored.spool] : []));
  }

  /** Whether files are still to be imported. */
  hasWork(): boolean {
    return this.entries.some((e) => e.state !== "done" && e.state !== "failed");
  }

  /** Whether some waiting file would be lost with the page. */
  hasVolatile(): boolean {
    return this.entries.some((e) => e.state !== "done" && e.state !== "failed" && (e.draft || !this.persist || e.audio?.kind !== "stored"));
  }

  owns(uploadId: string): boolean {
    return this.entries.some((e) => e.uploadId === uploadId && (e.state === "paused" || e.state === "running"));
  }

  private emit(save = true) {
    this.view = {
      items: this.entries.map((e) => ({ id: e.id, name: e.name, size: e.size, state: e.state, draft: e.draft, detail: e.detail, uploadId: e.uploadId, retryable: e.state === "failed" && Boolean(e.audio) })),
      active: this.active,
      hold: this.hold,
      stopping: this.stopping,
    };
    if (save && this.persist) {
      const kept: Saved[] = this.entries.flatMap((e) =>
        !e.draft && e.state !== "done" && e.state !== "failed" && e.audio?.kind === "stored"
          ? [{ id: e.id, name: e.name, size: e.size, ...(e.uploadId ? { uploadId: e.uploadId } : {}), settings: e.settings, stored: e.audio.stored }]
          : [],
      );
      try {
        if (kept.length) localStorage.setItem(KEY, JSON.stringify(kept));
        else localStorage.removeItem(KEY);
      } catch {
        /* the list lives as long as the page */
      }
    }
    for (const l of this.listeners) l();
  }

  /** Take back the files left waiting by an earlier page. One tab at a time keeps its list. */
  restore(): Promise<void> {
    this.restored ??= new Promise<void>((resolve) => {
      const take = () => {
        this.persist = true;
        const back = readSaved().map((s): Entry => {
          const paused = Boolean(s.uploadId && pendingImport(s.uploadId));
          return { id: s.id, name: s.name, size: s.size, state: paused ? "paused" : "waiting", draft: false, ...(paused ? { uploadId: s.uploadId } : {}), settings: s.settings, audio: { kind: "stored", stored: s.stored } };
        });
        this.entries = [...back, ...this.entries];
        if (back.length && !this.active) this.hold = { reason: "restored", message: RESTORED_MESSAGE };
        this.emit();
        resolve();
      };
      if (typeof navigator === "undefined" || !navigator.locks) return take();
      // The page being replaced may hold the lock a moment longer.
      const stop = new AbortController();
      const late = setTimeout(() => stop.abort(), readSaved().length ? 1_500 : 200);
      navigator.locks
        .request(LOCK, { signal: stop.signal }, () => {
          clearTimeout(late);
          take();
          return new Promise<void>(() => undefined);
        })
        .catch(() => {
          clearTimeout(late);
          resolve();
        });
    });
    return this.restored;
  }

  /** The page that runs the imports. Returns the function that detaches it. */
  attach(runner: QueueRunner): () => void {
    this.runner = runner;
    void this.drive();
    return () => {
      if (this.runner === runner) this.runner = null;
    };
  }

  /* ---------- Adding files ---------- */

  private memoryUsed(): number {
    return this.entries.reduce((n, e) => n + (e.audio?.kind === "parts" ? e.audio.memory : 0), 0);
  }

  private inMemory(parts: ClientChunkResult): Audio {
    const memory = bytesOf(parts);
    if (this.memoryUsed() + memory > QUEUE_MEMORY_BYTES) {
      void dropSlices(parts.parts);
      throw new Error("Pas assez d’espace libre sur cet appareil pour garder ce fichier en attente. Libérez de l’espace ou attendez la fin des autres imports, puis ajoutez-le de nouveau.");
    }
    return { kind: "parts", parts, memory };
  }

  private async fromFile(file: File, onProgress: ClientChunkProgress) {
    if (file.size > UPLOAD_MAX_BYTES) throw new Error(`Fichier trop volumineux (max ${sizeCap(UPLOAD_MAX_BYTES)}).`);
    const meta = await attachSniffedMetaToPickedFile(file);
    const check = await validatePlaudAudioFile(meta);
    if (!check.ok) throw new Error(check.detail ? `${check.error} ${check.detail}` : check.error);
    try {
      return { name: meta.name, audio: { kind: "stored", stored: await storeForLater(meta, meta.name, onProgress) } as Audio };
    } catch (err) {
      if (!(err instanceof NoDeviceRoom)) throw err;
    }
    // Other browsers keep reading the picked file itself.
    if (!isAppleWebKit()) return { name: meta.name, audio: { kind: "file", file: meta } as Audio };
    if (this.memoryUsed() + meta.size > QUEUE_MEMORY_BYTES && !/wav/i.test(meta.type)) {
      throw new Error("Pas assez d’espace libre sur cet appareil pour garder ce fichier en attente. Libérez de l’espace ou attendez la fin des autres imports, puis ajoutez-le de nouveau.");
    }
    return { name: meta.name, audio: this.inMemory(await prepareClientWhisperParts(meta, meta.name, { onProgress })) };
  }

  private async fromParts(name: string, parts: ClientChunkResult) {
    try {
      return { name, audio: { kind: "stored", stored: await storePrepared(parts) } as Audio };
    } catch (err) {
      if (!(err instanceof NoDeviceRoom)) throw err;
      return { name, audio: isAppleWebKit() ? this.inMemory(parts) : ({ kind: "parts", parts, memory: 0 } as Audio) };
    }
  }

  private push(name: string, size: number, load: NonNullable<Entry["load"]>, settings: QueueSettings | null): Entry {
    const e: Entry = { id: newHistoryId("file"), name: name || "audio", size, state: "loading", draft: !settings, settings: settings ?? { engine: "openai", options: {} }, load };
    this.entries.push(e);
    return e;
  }

  /** Add picked files. Without settings they wait for `confirm`. Resolves once every file is copied. */
  add(files: File[], settings: QueueSettings | null): Promise<void> {
    this.tidy();
    const added = files.map((f) => this.push(f.name, f.size, (p) => this.fromFile(f, p), settings));
    return this.loaded(added);
  }

  /** Add a file whose slices are already prepared, ahead of those waiting. */
  addPrepared(name: string, size: number, parts: ClientChunkResult, settings: QueueSettings | null): Promise<void> {
    this.tidy();
    const e = this.push(name, size, () => this.fromParts(name, parts), settings);
    this.entries.pop();
    const at = this.entries.findIndex((x) => x.state === "waiting" || x.state === "loading");
    this.entries.splice(at < 0 ? this.entries.length : at, 0, e);
    return this.loaded([e]);
  }

  /** A finished list makes way for a new one. */
  private tidy() {
    if (this.hasWork() || this.entries.some((e) => e.draft)) return;
    for (const e of this.entries) this.free(e);
    this.entries = [];
    this.failures = 0;
  }

  private waiters: { ids: Set<string>; done: () => void }[] = [];

  private loaded(added: Entry[]): Promise<void> {
    this.emit();
    const p = new Promise<void>((done) => this.waiters.push({ ids: new Set(added.map((e) => e.id)), done }));
    void this.load();
    return p;
  }

  private settle() {
    const pending = new Set(this.entries.filter((e) => e.state === "loading").map((e) => e.id));
    this.waiters = this.waiters.filter((w) => {
      for (const id of w.ids) if (pending.has(id)) return true;
      w.done();
      return false;
    });
  }

  /** Copy waiting files one at a time. */
  private async load() {
    if (this.loading) return;
    this.loading = true;
    try {
      for (let e = this.entries.find((x) => x.state === "loading"); e; e = this.entries.find((x) => x.state === "loading")) {
        const entry = e;
        let shown = 0;
        try {
          const { name, audio } = await entry.load!(({ index, total }) => {
            if (Date.now() - shown < 400) return;
            shown = Date.now();
            entry.detail = `${Math.round((index / Math.max(1, total)) * 100)} %`;
            this.emit(false);
          });
          entry.name = name;
          entry.audio = audio;
          entry.state = "waiting";
          entry.detail = undefined;
          if (!this.entries.includes(entry)) this.free(entry);
        } catch (err) {
          entry.state = "failed";
          entry.detail = textOf(err, "Import audio impossible.");
        }
        entry.load = undefined;
        this.emit();
        this.settle();
        void this.drive();
      }
    } finally {
      this.loading = false;
      this.settle();
    }
  }

  private free(e: Entry) {
    const a = e.audio;
    e.audio = undefined;
    if (a?.kind === "stored") void dropSpool(a.stored.spool);
    else if (a?.kind === "parts") void dropSlices(a.parts.parts);
  }

  private async open(e: Entry): Promise<ClientChunkResult | null> {
    const a = e.audio;
    if (!a) return null;
    if (a.kind === "stored") return loadStored(a.stored);
    if (a.kind === "parts") return a.parts;
    return prepareClientWhisperParts(a.file, a.file.name);
  }

  /* ---------- Choices of the user ---------- */

  confirm(settings: QueueSettings) {
    for (const e of this.entries) {
      if (!e.draft) continue;
      e.draft = false;
      e.settings = settings;
    }
    this.start();
  }

  cancelDrafts() {
    this.drop(this.entries.filter((e) => e.draft));
  }

  private drop(list: Entry[]) {
    for (const e of list) {
      if (e.state === "paused" && e.uploadId) this.runner?.abandon(e.uploadId);
      this.free(e);
    }
    this.entries = this.entries.filter((e) => !list.includes(e));
    if (!this.hasWork()) {
      this.clearTimer();
      this.hold = null;
      this.active = false;
      this.stopping = false;
      this.unsaved = null;
    }
    this.emit();
    this.settle();
    void this.drive();
  }

  remove(id: string) {
    const e = this.entries.find((x) => x.id === id);
    if (e && e.state !== "running") this.drop([e]);
  }

  /** Empty the list, except the file being imported. */
  clear() {
    this.drop(this.entries.filter((e) => e.state !== "running"));
  }

  retry(id: string) {
    const e = this.entries.find((x) => x.id === id);
    if (!e || e.state !== "failed" || !e.audio) return;
    e.state = "waiting";
    e.detail = undefined;
    e.uploadId = undefined;
    if (e.draft) this.emit();
    else this.start();
  }

  start() {
    this.clearTimer();
    this.failures = 0;
    this.hold = null;
    this.stopping = false;
    this.active = true;
    this.emit();
    void this.drive();
  }

  /** Stop once the current file is done. */
  stop() {
    if (this.driving) {
      this.stopping = true;
      this.emit(false);
    } else this.pause({ reason: "user", message: STOPPED_MESSAGE });
  }

  /** Hold the list for lack of room on the server. */
  waitForRoom() {
    this.pause({ reason: "room", message: ROOM_MESSAGE });
  }

  /** Something that held the list may be over: the connection or the session is back. */
  wake() {
    if (this.hold?.reason === "offline" || this.hold?.reason === "room") this.start();
    else void this.drive();
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private pause(hold: QueueHold) {
    this.clearTimer();
    this.active = false;
    this.stopping = false;
    this.hold = this.hasWork() || hold.reason === "unsaved" ? hold : null;
    if (this.hold && (hold.reason === "room" || hold.reason === "offline")) {
      const ms = this.retryMs[Math.min(this.retries++, this.retryMs.length - 1)]!;
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.hold === hold) this.start();
      }, ms);
    }
    this.emit();
  }

  /* ---------- Importing ---------- */

  /** Slices of an interrupted import of this list. */
  async slicesFor(uploadId: string): Promise<File[] | null> {
    const e = this.entries.find((x) => x.uploadId === uploadId && x.state === "paused");
    return e ? ((await this.open(e).catch(() => null))?.parts ?? null) : null;
  }

  /** An interrupted import of this list was carried on, or given up, outside the list. */
  settled(uploadId: string, outcome: QueueOutcome | null) {
    const e = this.entries.find((x) => x.uploadId === uploadId && x.state === "paused");
    if (!e) return;
    if (!outcome) {
      this.free(e);
      this.entries = this.entries.filter((x) => x !== e);
      this.emit();
      if (this.hold?.reason === "paused" || this.hold?.reason === "restored") this.start();
      return;
    }
    const wanted = this.active || this.hold?.reason === "paused" || this.hold?.reason === "restored";
    if (wanted) {
      this.active = true;
      this.hold = null;
    }
    this.apply(e, outcome);
    this.emit();
    void this.drive();
  }

  private apply(e: Entry, o: QueueOutcome) {
    e.detail = undefined;
    if (o.kind === "done" || o.kind === "unsaved") {
      e.state = "done";
      e.uploadId = o.uploadId;
      this.free(e);
      this.failures = 0;
      this.retries = 0;
      if (o.kind === "unsaved") {
        this.unsaved = o.uploadId;
        this.pause({ reason: "unsaved", message: o.message });
      }
    } else if (o.kind === "paused") {
      e.state = "paused";
      e.uploadId = o.uploadId;
      this.pause({ reason: "paused", message: o.message });
    } else if (o.kind === "again") {
      e.state = "waiting";
      e.uploadId = undefined;
    } else if (o.kind === "room") {
      e.state = "waiting";
      e.uploadId = undefined;
      this.waitForRoom();
    } else if (o.kind === "blocked") {
      e.state = "waiting";
      e.uploadId = undefined;
      this.pause({ reason: o.offline ? "offline" : "blocked", message: o.message });
    } else {
      e.state = "failed";
      e.uploadId = undefined;
      e.detail = o.message;
      if (++this.failures >= MAX_FAILURES && this.entries.some((x) => x.state === "waiting" || x.state === "loading")) {
        this.pause({ reason: "failures", message: `${MAX_FAILURES} fichiers de suite n’ont pas pu être importés. Les autres restent en attente.` });
      }
    }
  }

  private next(): Entry | undefined {
    return this.entries.find((e) => e.state === "paused") ?? this.entries.find((e) => !e.draft && (e.state === "waiting" || e.state === "loading"));
  }

  /** Import waiting files one after another. */
  async drive(): Promise<void> {
    if (this.driving || !this.active || !this.runner) return;
    this.driving = true;
    try {
      if (this.unsaved) {
        const id = this.unsaved;
        if (!(await this.runner.save(id))) {
          this.pause({ reason: "unsaved", message: "La dernière diarisation n’est toujours pas enregistrée dans l’historique. Les autres fichiers restent en attente." });
          return;
        }
        this.unsaved = null;
      }
      while (this.active && this.runner?.idle()) {
        const e = this.next();
        if (!e) {
          this.active = false;
          this.stopping = false;
          this.emit();
          return;
        }
        if (e.state === "loading") return;
        const runner = this.runner;
        const resume = e.state === "paused" ? e.uploadId : undefined;
        e.state = "running";
        this.emit();
        let gateway: ClientChunkResult | null = null;
        let o: QueueOutcome;
        try {
          gateway = await this.open(e);
          if (resume) o = await runner.resume(resume, gateway);
          else if (!gateway) {
            e.audio = undefined;
            o = { kind: "failed", message: "La copie de ce fichier n’est plus sur l’appareil. Ajoutez-le de nouveau." };
          } else {
            o = await runner.run({
              name: e.name,
              title: displayTitleFromFileName(e.name) || "Diarisation",
              gateway,
              settings: e.settings,
              onStart: (id) => {
                e.uploadId = id;
                this.emit();
              },
            });
          }
        } catch (err) {
          o = resume ? { kind: "paused", uploadId: resume, message: textOf(err, "Reprise impossible.") } : { kind: "failed", message: textOf(err, "Diarisation impossible.") };
        }
        if (gateway) closeSlices(gateway.parts);
        this.apply(e, o);
        if (this.stopping && this.active) this.pause({ reason: "user", message: STOPPED_MESSAGE });
        this.emit();
      }
    } finally {
      this.driving = false;
    }
  }
}

let shared: ImportQueue | null = null;

/** The list of this tab; it outlives a move between pages of the app. */
export function importQueue(): ImportQueue {
  return (shared ??= new ImportQueue());
}
