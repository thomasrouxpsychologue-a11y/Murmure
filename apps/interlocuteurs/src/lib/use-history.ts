"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isAuthSessionError } from "./api-fetch";
import { renameSpeaker } from "./diarization-build";
import { diarizationToMarkdown } from "./export-diarization";
import { deleteHistoryEntry, HistoryError, listHistory, loadHistoryEntry, loadMarkdownFile, saveHistoryEntry } from "./history-client";
import { newHistoryId, type HistoryEntry, type HistorySummary } from "./history-types";
import { buildMarkdownFile } from "./markdown-file";

const EDIT_DELAY_MS = 700;

export type SaveState = "idle" | "saving" | "saved" | "error";

type Pending = {
  entry: HistoryEntry;
  exists: boolean;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  running: Promise<void> | null;
  deleted: boolean;
  onStored?: () => void;
};

type Listener = (id: string, state: SaveState, summary?: HistorySummary, error?: string) => void;

/**
 * Writes outlive the component that made them, so leaving the page for
 * another surface still stores the last edit.
 */
const pending = new Map<string, Pending>();
const listeners = new Set<Listener>();

function emit(...args: Parameters<Listener>) {
  for (const l of listeners) l(...args);
}

function message(err: unknown, fallback: string): string {
  if (isAuthSessionError(err)) return "Session Cursor expirée — rouvrez l’app depuis Cursor.";
  return err instanceof HistoryError ? err.message : fallback;
}

function flush(id: string, keepalive = false): Promise<void> {
  const p = pending.get(id);
  if (!p) return Promise.resolve();
  if (p.timer) clearTimeout(p.timer);
  p.timer = null;
  if (p.running) return p.running;
  if (!p.dirty || p.deleted) return Promise.resolve();
  p.running = (async () => {
    try {
      while (p.dirty && !p.deleted) {
        p.dirty = false;
        emit(id, "saving");
        const summary = await saveHistoryEntry(p.entry, !p.exists, keepalive);
        p.exists = true;
        p.onStored?.();
        p.onStored = undefined;
        if (!p.dirty && !p.deleted) emit(id, "saved", summary);
      }
      if (p.deleted) pending.delete(id);
      else if (!p.dirty) pending.delete(id);
    } catch (err) {
      if (p.deleted) return;
      if (err instanceof HistoryError && err.code === "not_found") {
        pending.delete(id);
        emit(id, "error", undefined, err.message);
        return;
      }
      p.dirty = true;
      emit(id, "error", undefined, message(err, "Enregistrement dans l’historique impossible."));
    } finally {
      p.running = null;
      if (p.deleted) pending.delete(id);
    }
  })();
  return p.running;
}

function queue(entry: HistoryEntry, exists: boolean, delay: number, onStored?: () => void): Promise<void> {
  let p = pending.get(entry.id);
  if (!p) {
    p = { entry, exists, dirty: true, timer: null, running: null, deleted: false };
    pending.set(entry.id, p);
  }
  p.entry = entry;
  if (onStored) p.onStored = onStored;
  p.dirty = true;
  if (p.timer) clearTimeout(p.timer);
  p.timer = null;
  if (delay <= 0) return flush(entry.id);
  emit(entry.id, "saving");
  p.timer = setTimeout(() => void flush(entry.id), delay);
  return Promise.resolve();
}

function flushAll(keepalive = false) {
  for (const id of pending.keys()) void flush(id, keepalive);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => flushAll(true));
  document.addEventListener("visibilitychange", () => {
    flushAll(document.visibilityState === "hidden");
  });
  window.addEventListener("online", () => flushAll());
}

/** Try again to store an entry; true when nothing is left unsaved. */
export async function storeNow(id: string): Promise<boolean> {
  await flush(id);
  return !pending.has(id);
}

/** The stored Markdown file of an entry, once its pending edits are saved. */
export async function readMarkdownFile(id: string) {
  await flush(id);
  const local = pending.get(id);
  // Saving failed: show what is on screen.
  return local ? buildMarkdownFile(local.entry) : loadMarkdownFile(id).then(({ file, content }) => ({ filename: file.filename, content }));
}

/** The result on screen, kept in sync with its history entry. */
export function useSavedResult() {
  const [entry, setEntry] = useState<HistoryEntry | null>(null);
  const [showMd, setShowMd] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const current = useRef<HistoryEntry | null>(null);
  const stored = useRef(new Set<string>());

  useEffect(() => {
    const l: Listener = (id, state, summary, error) => {
      if (summary) stored.current.add(id);
      if (current.current?.id !== id) return;
      setSaveState(state);
      setSaveError(error ?? null);
    };
    listeners.add(l);
    return () => {
      listeners.delete(l);
      flushAll();
    };
  }, []);

  const generation = useRef(0);

  const show = useCallback((next: HistoryEntry | null, state: SaveState) => {
    generation.current += 1;
    if (current.current && current.current.id !== next?.id) void flush(current.current.id);
    current.current = next;
    setEntry(next);
    setShowMd(false);
    setSaveState(state);
    setSaveError(null);
  }, []);

  const clear = useCallback(() => show(null, "idle"), [show]);

  const create = useCallback(
    async (data: Omit<HistoryEntry, "id">, id = newHistoryId(), onStored?: () => void) => {
      const next = { ...data, id };
      show(next, "saving");
      await queue(next, false, 0, onStored);
    },
    [show],
  );

  const open = useCallback(
    async (id: string): Promise<boolean> => {
      const g = ++generation.current;
      await flush(id);
      const local = pending.get(id);
      const next = local ? local.entry : await loadHistoryEntry(id);
      if (g !== generation.current) return false;
      if (!local || local.exists) stored.current.add(id);
      show(next, local ? "error" : "saved");
      if (local) setSaveError("Modifications non enregistrées.");
      return true;
    },
    [show],
  );

  const edit = useCallback((update: (e: HistoryEntry) => HistoryEntry) => {
    const prev = current.current;
    if (!prev) return;
    const next = update(prev);
    current.current = next;
    setEntry(next);
    void queue(next, stored.current.has(next.id), EDIT_DELAY_MS);
  }, []);

  const rename = useCallback(
    (speakerId: string, label: string) =>
      edit((e) => {
        const result = renameSpeaker(e.result, speakerId, label);
        return { ...e, result, markdown: diarizationToMarkdown(result) };
      }),
    [edit],
  );

  const setMarkdown = useCallback((markdown: string) => edit((e) => ({ ...e, markdown })), [edit]);

  const retrySave = useCallback(() => {
    const e = current.current;
    if (e) void queue(e, stored.current.has(e.id), 0);
  }, []);

  return { entry, showMd, setShowMd, saveState, saveError, clear, create, open, rename, setMarkdown, retrySave };
}

function newestFirst(a: HistorySummary, b: HistorySummary): number {
  return a.startedAt === b.startedAt ? (a.id < b.id ? 1 : -1) : a.startedAt < b.startedAt ? 1 : -1;
}

export function useHistoryList() {
  const [entries, setEntries] = useState<HistorySummary[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  /** Changes made while a list request was in flight. */
  const recent = useRef(new Map<string, HistorySummary | null>());

  const refresh = useCallback(async () => {
    const n = ++seq.current;
    recent.current.clear();
    setLoading(true);
    try {
      const page = await listHistory(0);
      if (n !== seq.current) return;
      const changes = recent.current;
      const kept = page.entries.filter((e) => !changes.has(e.id));
      const added = [...changes.values()].filter((e): e is HistorySummary => e !== null);
      setEntries([...added, ...kept].sort(newestFirst));
      setMore(page.more);
      setError(null);
    } catch (err) {
      if (n === seq.current) setError(message(err, "Historique indisponible pour le moment."));
    } finally {
      if (n === seq.current) setLoading(false);
    }
  }, []);

  const loadMore = useCallback(async () => {
    const n = ++seq.current;
    setLoading(true);
    try {
      const page = await listHistory(entries?.length ?? 0);
      if (n !== seq.current) return;
      setEntries((prev) => {
        const seen = new Set((prev ?? []).map((e) => e.id));
        return [...(prev ?? []), ...page.entries.filter((e) => !seen.has(e.id))];
      });
      setMore(page.more);
      setError(null);
    } catch (err) {
      if (n === seq.current) setError(message(err, "Historique indisponible pour le moment."));
    } finally {
      if (n === seq.current) setLoading(false);
    }
  }, [entries]);

  useEffect(() => {
    void refresh();
    const l: Listener = (_id, _state, summary) => {
      if (!summary) return;
      recent.current.set(summary.id, summary);
      setEntries((prev) => [summary, ...(prev ?? []).filter((e) => e.id !== summary.id)].sort(newestFirst));
    };
    listeners.add(l);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      listeners.delete(l);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  const remove = useCallback(async (id: string) => {
    const p = pending.get(id);
    if (p) {
      p.onStored?.();
      p.deleted = true;
      if (p.timer) clearTimeout(p.timer);
      await p.running;
      pending.delete(id);
    }
    try {
      await deleteHistoryEntry(id);
    } catch (err) {
      if (p) {
        p.deleted = false;
        pending.set(id, p);
      }
      throw new Error(message(err, "Suppression impossible. Réessayez."));
    }
    recent.current.set(id, null);
    setEntries((prev) => (prev ?? []).filter((e) => e.id !== id));
  }, []);

  return { entries, more, error, loading, refresh, loadMore, remove };
}
