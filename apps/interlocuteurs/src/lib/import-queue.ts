/**
 * Files waiting to be imported in this tab. Any number may wait; they are
 * imported one at a time, so a single import holds temporary audio on the
 * server. Waiting files stay on the device (IndexedDB) and cost little memory.
 */

import { attachSniffedMetaToPickedFile, displayTitleFromFileName } from "./audio-file";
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
import { pendingImport, updateImport } from "./import-store";
import { validatePlaudAudioFile } from "./plaud-audio";
import { closeSlices, dropSlices, dropSpool, protectSpools, spoolOf } from "./slice-store";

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
  /** People chosen for this file, as shown in the list. */
  people?: string;
  /** The device had no storage for this file: it is lost when the page closes. */
  unstored: boolean;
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
  /** Cut the import or the preparation that is running now. */
  halt: () => void;
  /** Try again to save a result; true once it is stored. */
  save: (uploadId: string) => Promise<boolean>;
};

type Audio =
  | { kind: "stored"; stored: StoredAudio }
  | { kind: "parts"; parts: ClientChunkResult }
  /** `file` stays readable until `release` is called. */
  | { kind: "file"; file: File; release?: () => void };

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
/** Present while the list is meant to carry on by itself after a reload. */
const GO_KEY = "interlocuteurs.queue.go.v1";
const LOCK = "interlocuteurs-queue";
/** A list left longer than this waits for the user, like an interrupted import. */
const GO_MS = 13 * 3600 * 1000;
/** Reloads in a row during the same file after which the list waits for the user, in case that file brings the page down. */
const MAX_RELOADS = 3;
/** After the device refused storage, files of that size or more skip it for this long. */
const FULL_MS = 60_000;
/** Waits before trying again when the server has no room or cannot be reached. */
const RETRY_MS = [30_000, 60_000, 120_000, 240_000, 300_000];
/** Failures in a row after which the list stops, in case the cause is shared by every file. */
const MAX_FAILURES = 3;

export const ROOM_MESSAGE =
  "L’espace temporaire du serveur est plein pour le moment. Vos fichiers restent en attente : l’import reprendra tout seul dès que de la place se libère.";
const RESTORED_MESSAGE = "Ces fichiers attendaient avant la fermeture de la page. Reprenez la file d’attente pour continuer.";
export const STOPPED_MESSAGE =
  "Traitement arrêté. Les fichiers déjà terminés restent dans l’historique. Le fichier en cours peut être repris ou abandonné. Les autres restent en attente.";

const RELOADED_MESSAGE = "La page s’est rechargée plusieurs fois pendant ce fichier. Reprenez la file d’attente pour continuer.";
const LOST_FILE = "Ce fichier n’est plus lisible sur l’appareil. Ajoutez-le de nouveau.";

function peopleOf(o: ImportOptions): string | undefined {
  const names = o.people ?? [];
  const n = Math.max(o.speakerCount ?? 0, names.length);
  if (names.length) return `${names.slice(0, 3).join(", ")}${n > Math.min(3, names.length) ? ` +${n - Math.min(3, names.length)}` : ""}`;
  return n ? `${n} personne${n > 1 ? "s" : ""}` : undefined;
}
const textOf = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

function cleanOptions(raw: unknown): ImportOptions {
  const o = (raw ?? {}) as ImportOptions;
  const speakerCount = parseSpeakerCount(o.speakerCount);
  const people = parsePeople(Array.isArray(o.people) ? o.people : []);
  return {
    ...(speakerCount ? { speakerCount } : {}),
    vocabulary: Array.isArray(o.vocabulary) ? parseVocabulary(o.vocabulary.join(",")) : [],
    ...(people.length ? { people, peopleInOrder: Boolean(o.peopleInOrder) } : {}),
    ...(o.speakerLock && speakerCount ? { speakerLock: true } : {}),
  };
}

type Saved = { id: string; name: string; size: number; uploadId?: string; failed?: string; settings: QueueSettings; stored: StoredAudio };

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
          ...(typeof e.failed === "string" ? { failed: e.failed.slice(0, 600) } : typeof e.uploadId === "string" && isHistoryId(e.uploadId) ? { uploadId: e.uploadId } : {}),
          settings: { engine: e.settings?.engine === "precision" ? "precision" : "openai", options: cleanOptions(e.settings?.options) },
          stored: { uploadName: String(s.uploadName || "audio.bin"), uploadMime: String(s.uploadMime || ""), size: Number(s.size), spool: s.spool, ...(s.streamed ? { streamed: true } : {}) },
        },
      ];
    });
  } catch {
    return [];
  }
}

type Go = { at: number; entry?: string; reloads: number };

function readGo(): Go | null {
  try {
    const g = JSON.parse(localStorage.getItem(GO_KEY) ?? "null") as Partial<Go> | null;
    if (!g || !(Date.now() - Number(g.at) < GO_MS)) return null;
    return { at: Number(g.at), entry: typeof g.entry === "string" ? g.entry : undefined, reloads: Number(g.reloads) || 0 };
  } catch {
    return null;
  }
}

/** Imports that belong to a waiting list kept on this device, whichever tab drives it. */
export function savedQueueImports(): string[] {
  return readSaved().flatMap((e) => (e.uploadId ? [e.uploadId] : []));
}

/** Each call takes a hold; `clear` runs once every hold is let go. */
function holds(clear: () => void): () => () => void {
  let holders = 0;
  return () => {
    holders++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--holders === 0) clear();
    };
  };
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
  /** The restored list was running and should carry on once the page is ready. */
  private carryOn = false;
  private reloads: { entry?: string; n: number } = { n: 0 };
  private full: { size: number; at: number } | null = null;
  private prep: AbortController | null = null;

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

  /** Whether a file of the list is being imported right now. */
  isRunning(): boolean {
    return this.entries.some((e) => e.state === "running");
  }

  hasDrafts(): boolean {
    return this.entries.some((e) => e.draft);
  }

  owns(uploadId: string): boolean {
    return this.entries.some((e) => e.uploadId === uploadId && (e.state === "paused" || e.state === "running"));
  }

  private emit(save = true) {
    this.view = {
      items: this.entries.map((e) => ({ id: e.id, name: e.name, size: e.size, state: e.state, draft: e.draft, detail: e.detail, uploadId: e.uploadId, retryable: e.state === "failed" && Boolean(e.audio),
        people: e.draft ? undefined : peopleOf(e.settings.options),
        unstored: e.state !== "done" && e.state !== "failed" && Boolean(e.audio) && e.audio!.kind !== "stored",
      })),
      active: this.active,
      hold: this.hold,
      stopping: this.stopping,
    };
    if (save && this.persist) {
      const kept: Saved[] = this.entries.flatMap((e) =>
        !e.draft && e.state !== "done" && e.audio?.kind === "stored"
          ? [{ id: e.id, name: e.name, size: e.size, ...(e.state === "failed" ? { failed: (e.detail ?? "").slice(0, 600) } : e.uploadId ? { uploadId: e.uploadId } : {}), settings: e.settings, stored: e.audio.stored }]
          : [],
      );
      try {
        if (kept.length) localStorage.setItem(KEY, JSON.stringify(kept));
        else localStorage.removeItem(KEY);
        if (kept.some((k) => k.failed === undefined) && this.goesOn()) {
          const entry = this.next(true)?.id;
          const go: Go = { at: Date.now(), entry, reloads: entry === this.reloads.entry ? this.reloads.n : 0 };
          localStorage.setItem(GO_KEY, JSON.stringify(go));
        } else localStorage.removeItem(GO_KEY);
      } catch {
        /* the list lives as long as the page */
      }
    }
    for (const l of this.listeners) l();
  }

  /** Whether a reloaded page should carry on with the list by itself. */
  private goesOn(): boolean {
    if (this.carryOn) return true;
    if (this.active) return !this.stopping;
    const why = this.hold?.reason;
    if (why === "paused") return !this.entries.some((e) => e.state === "paused" && e.uploadId && pendingImport(e.uploadId)?.held);
    return why === "room" || why === "offline" || why === "blocked";
  }

  /** Take back the files left waiting by an earlier page. One tab at a time keeps its list. */
  restore(): Promise<void> {
    this.restored ??= new Promise<void>((resolve) => {
      let late = false;
      const take = () => {
        this.persist = true;
        const go = readGo();
        const back = readSaved().map((s): Entry => {
          if (s.failed !== undefined) return { id: s.id, name: s.name, size: s.size, state: "failed", detail: s.failed || "Import audio impossible.", draft: false, settings: s.settings, audio: { kind: "stored", stored: s.stored } };
          const paused = Boolean(s.uploadId && pendingImport(s.uploadId));
          return { id: s.id, name: s.name, size: s.size, state: paused ? "paused" : "waiting", draft: false, ...(paused ? { uploadId: s.uploadId } : {}), settings: s.settings, audio: { kind: "stored", stored: s.stored } };
        });
        this.entries = [...back, ...this.entries];
        if (back.some((e) => e.state !== "failed") && !this.active) {
          const first = this.next()?.id;
          const n = go && go.entry === first ? go.reloads + 1 : 1;
          const held = back.some((e) => e.uploadId && pendingImport(e.uploadId)?.held);
          if (go && !held && !late && n <= MAX_RELOADS) {
            this.carryOn = true;
            this.reloads = { entry: first, n };
          } else this.hold = { reason: "restored", message: go && !held && !late ? RELOADED_MESSAGE : RESTORED_MESSAGE };
        }
        this.emit();
        resolve();
      };
      if (typeof navigator === "undefined" || !navigator.locks) return take();
      // The page being replaced may hold the lock a moment longer. Another tab
      // that keeps it hands the list over once it closes.
      const timer = setTimeout(() => {
        late = true;
        resolve();
      }, readSaved().length ? 1_500 : 200);
      try {
        navigator.locks
          .request(LOCK, () => {
            clearTimeout(timer);
            take();
            return new Promise<void>(() => undefined);
          })
          .catch(() => {
            clearTimeout(timer);
            resolve();
          });
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    return this.restored;
  }

  /** The page is ready: carry on with a list that was running before the reload. */
  goOn() {
    if (!this.carryOn) return;
    this.carryOn = false;
    if (!this.hasWork()) return this.emit();
    this.active = true;
    this.hold = null;
    this.emit();
    void this.drive();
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

  private async fromFile(file: File, onProgress: ClientChunkProgress, hold: () => () => void) {
    if (file.size > UPLOAD_MAX_BYTES) throw new Error(`Fichier trop volumineux (max ${sizeCap(UPLOAD_MAX_BYTES)}).`);
    const meta = await attachSniffedMetaToPickedFile(file);
    const check = await validatePlaudAudioFile(meta);
    if (!check.ok) throw new Error(check.detail ? `${check.error} ${check.detail}` : check.error);
    const skip = this.full && meta.size >= this.full.size && Date.now() - this.full.at < FULL_MS;
    try {
      return { name: meta.name, audio: { kind: "stored", stored: await storeForLater(meta, meta.name, onProgress, Boolean(skip)) } as Audio };
    } catch (err) {
      if (!(err instanceof NoDeviceRoom)) throw err;
      if (!skip) this.full = { size: Math.min(meta.size, this.full?.size ?? Infinity), at: Date.now() };
    }
    // Without device storage the picked file itself waits, unread, and is
    // prepared at its turn the way a file imported alone is.
    return { name: meta.name, audio: { kind: "file", file: meta, release: hold() } as Audio };
  }

  private async fromParts(name: string, parts: ClientChunkResult) {
    try {
      return { name, audio: { kind: "stored", stored: await storePrepared(parts) } as Audio };
    } catch (err) {
      if (!(err instanceof NoDeviceRoom)) throw err;
      // These slices are already prepared: keep them as they are.
      return { name, audio: { kind: "parts", parts } as Audio };
    }
  }

  private push(name: string, size: number, load: NonNullable<Entry["load"]>, settings: QueueSettings | null): Entry {
    const e: Entry = { id: newHistoryId("file"), name: name || "audio", size, state: "loading", draft: !settings, settings: settings ?? { engine: "openai", options: {} }, load };
    this.entries.push(e);
    return e;
  }

  /**
   * Add picked files. Without settings they wait for `confirm`. Resolves once
   * every file is copied. `release` is called when the picked files are no
   * longer needed, which may be after their import.
   */
  add(files: File[], settings: QueueSettings | null, release: () => void = () => undefined): Promise<void> {
    this.tidy();
    const hold = holds(release);
    const batch = hold();
    const added = files.map((f) => this.push(f.name, f.size, (p) => this.fromFile(f, p, hold), settings));
    return this.loaded(added).then(batch);
  }


  /** Bytes of files that wait in memory for lack of device storage. */
  unstoredBytes(): number {
    return this.entries.reduce((n, e) => n + (e.audio && e.audio.kind !== "stored" ? e.size : 0), 0);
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
    if (a?.kind === "stored") {
      this.full = null;
      void dropSpool(a.stored.spool);
    } else if (a?.kind === "parts") void dropSlices(a.parts.parts);
    else a?.release?.();
  }

  private async open(e: Entry): Promise<ClientChunkResult | null> {
    const a = e.audio;
    if (!a) return null;
    if (a.kind === "stored") return loadStored(a.stored);
    if (a.kind === "parts") return a.parts;
    const readable = await a.file.slice(0, 16).arrayBuffer().then((b) => b.byteLength > 0, () => false);
    if (!readable) {
      this.free(e);
      throw new Error(LOST_FILE);
    }
    let shown = 0;
    const parts = await prepareClientWhisperParts(a.file, a.file.name, {
      retained: true,
      signal: this.prep?.signal,
      onProgress: ({ index, total }) => {
        if (Date.now() - shown < 400) return;
        shown = Date.now();
        e.detail = `${Math.round((index / Math.max(1, total)) * 100)} %`;
        this.emit(false);
      },
    });
    e.detail = undefined;
    // Room on the device came back meanwhile: keep that copy from now on.
    const spool = spoolOf(parts.parts);
    if (spool) {
      e.audio = { kind: "stored", stored: { ...(parts.streamed ? { streamed: true } : {}), uploadName: parts.uploadName, uploadMime: parts.uploadMime, size: parts.parts.reduce((n, p) => n + p.size, 0), spool } };
      a.release?.();
      this.emit();
    }
    return parts;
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

  cancelDrafts(keep: string[] = []) {
    this.drop(this.entries.filter((e) => e.draft && !keep.includes(e.id)));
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
      this.carryOn = false;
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
    this.carryOn = false;
    this.reloads = { n: 0 };
    this.failures = 0;
    this.hold = null;
    this.stopping = false;
    this.active = true;
    this.emit();
    void this.drive();
  }

  /** Stop the current file now, and hold the rest of the list. */
  stop() {
    this.stopping = true;
    this.prep?.abort();
    this.runner?.halt();
    if (this.driving) this.emit();
    else this.pause({ reason: "user", message: STOPPED_MESSAGE });
  }

  /** Hold the list for lack of room on the server. */
  waitForRoom() {
    this.pause({ reason: "room", message: ROOM_MESSAGE });
  }

  /** Something that held the list may be over: the connection or the session is back. */
  wake() {
    const why = this.hold?.reason;
    if (why === "offline" || why === "room" || why === "blocked" || (why === "paused" && this.goesOn())) this.start();
    else void this.drive();
  }

  /** Carry on with an interrupted import of this list, then with the files after it. */
  resume(uploadId: string, auto = false): boolean {
    if (!this.owns(uploadId)) return false;
    if (this.entries.some((e) => e.uploadId === uploadId && e.state === "running")) return true;
    if (auto && (this.hold?.reason === "user" || this.hold?.reason === "failures" || this.hold?.reason === "unsaved")) return true;
    if (this.carryOn) this.goOn();
    else if (auto && this.hold?.reason === "restored" && this.hold.message === RELOADED_MESSAGE) return true;
    else this.start();
    return true;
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
      if (this.stopping) updateImport(o.uploadId, { held: true });
      this.pause({ reason: this.stopping ? "user" : "paused", message: this.stopping ? STOPPED_MESSAGE : o.message });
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

  private next(current = false): Entry | undefined {
    return (current ? this.entries.find((e) => e.state === "running") : undefined) ?? this.entries.find((e) => e.state === "paused") ?? this.entries.find((e) => !e.draft && (e.state === "waiting" || e.state === "loading"));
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
        this.prep = new AbortController();
        let gateway: ClientChunkResult | null = null;
        let o: QueueOutcome;
        try {
          gateway = resume ? await this.open(e).catch(() => null) : await this.open(e);
          if (this.stopping) {
            o = resume && e.uploadId ? { kind: "paused", uploadId: e.uploadId, message: STOPPED_MESSAGE } : { kind: "again" };
          } else if (resume) o = await runner.resume(resume, gateway);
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
          const stopped = this.stopping || (err instanceof Error && err.name === "AbortError");
          o = stopped
            ? resume && (e.uploadId || resume)
              ? { kind: "paused", uploadId: e.uploadId || resume, message: STOPPED_MESSAGE }
              : { kind: "again" }
            : resume
              ? { kind: "paused", uploadId: resume, message: textOf(err, "Reprise impossible.") }
              : { kind: "failed", message: textOf(err, "Diarisation impossible.") };
        } finally {
          this.prep = null;
        }
        if (gateway) closeSlices(gateway.parts);
        this.reloads = { n: 0 };
        this.apply(e, o);
        if (this.stopping && this.active) this.pause({ reason: "user", message: STOPPED_MESSAGE });
        else if (this.stopping) this.stopping = false;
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
