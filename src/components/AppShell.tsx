"use client";

import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import { ImportPanel } from "./ImportPanel";
import { JournalList } from "./JournalList";
import { EntryDetail } from "./EntryDetail";
import { MegaPanel } from "./MegaPanel";
import {
  defaultTitle,
  deleteEntry,
  listEntries,
  replaceAllEntries,
  saveEntry,
  searchEntries,
} from "../lib/storage";
import type { DiaryEntry, StatusResponse, SummarizeResponse, TranscribeResponse } from "../lib/types";

type View = "home" | "journal" | "detail" | "compte";

function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `note-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function AppShell() {
  const [view, setView] = useState<View>("home");
  const [entries, setEntries] = useState<DiaryEntry[]>([]);
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [apiStatus, setApiStatus] = useState<StatusResponse | null>(null);
  const [, startTransition] = useTransition();

  const refresh = useCallback(async () => {
    const rows = await listEntries();
    startTransition(() => setEntries(rows));
  }, []);

  useEffect(() => {
    void refresh();
    void fetch("/api/status")
      .then((r) => r.json())
      .then((d: StatusResponse) => setApiStatus(d))
      .catch(() =>
        setApiStatus({ whisperReady: false, llmReady: false, megaReady: false }),
      );
  }, [refresh]);

  const filtered = useMemo(() => searchEntries(entries, query), [entries, query]);
  const active = entries.find((e) => e.id === activeId) ?? null;

  async function handleAudio(
    blob: Blob,
    meta: { source: "upload" | "mega"; durationMs?: number; fileName?: string },
  ) {
    setBusy(true);
    setStatusMsg("Transcription en cours…");
    try {
      const form = new FormData();
      const fromName = meta.fileName?.includes(".")
        ? meta.fileName.slice(meta.fileName.lastIndexOf(".") + 1).toLowerCase()
        : "";
      const ext =
        fromName ||
        (blob.type.includes("mpeg") || blob.type.includes("mp3")
          ? "mp3"
          : blob.type.includes("mp4") || blob.type.includes("m4a")
            ? "m4a"
            : blob.type.includes("ogg")
              ? "ogg"
              : blob.type.includes("wav")
                ? "wav"
                : "webm");
      form.append("audio", blob, meta.fileName || `note.${ext}`);

      const res = await fetch("/api/transcribe", { method: "POST", body: form });
      const data = (await res.json()) as TranscribeResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || "Transcription impossible");
      }

      let summary: string | undefined;
      if (!data.demoMode && data.text && data.text.length >= 40) {
        setStatusMsg("Résumé en cours…");
        try {
          const sRes = await fetch("/api/summarize", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ transcript: data.text }),
          });
          if (sRes.ok) {
            const sData = (await sRes.json()) as SummarizeResponse;
            if (sData.summary) summary = sData.summary;
          }
        } catch {
          // summary is optional
        }
      }

      const now = new Date();
      const titleFromFile = meta.fileName
        ? meta.fileName.replace(/\.[^.]+$/, "").trim()
        : "";
      const entry: DiaryEntry = {
        id: newId(),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        title: titleFromFile || defaultTitle(now),
        transcript: data.text,
        summary,
        durationMs: meta.durationMs,
        source: meta.source,
        demoMode: data.demoMode,
        audioMimeType: blob.type,
      };
      await saveEntry(entry);
      await refresh();
      setActiveId(entry.id);
      setView("detail");
      setStatusMsg(
        data.demoMode
          ? data.message || "Note enregistrée en mode démo."
          : "Note transcrite.",
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Erreur inattendue.");
    } finally {
      setBusy(false);
    }
  }

  async function patchActive(
    patch: Pick<DiaryEntry, "title" | "transcript" | "summary">,
  ) {
    if (!active) return;
    const next: DiaryEntry = {
      ...active,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await saveEntry(next);
    await refresh();
  }

  async function removeActive() {
    if (!active) return;
    await deleteEntry(active.id);
    setActiveId(null);
    await refresh();
    setView("journal");
  }

  return (
    <div className="shell">
      <div className="atmosphere" aria-hidden />

      <header className="topbar">
        <nav className="tabs" aria-label="Navigation">
          <button
            type="button"
            className={view === "home" ? "tab is-active" : "tab"}
            onClick={() => setView("home")}
          >
            Importer
          </button>
          <button
            type="button"
            className={view === "journal" || view === "detail" ? "tab is-active" : "tab"}
            onClick={() => {
              setView("journal");
              setActiveId(null);
            }}
          >
            Journal
          </button>
          <button
            type="button"
            className={view === "compte" ? "tab is-active" : "tab"}
            onClick={() => {
              setView("compte");
              setActiveId(null);
            }}
          >
            Compte
          </button>
        </nav>
      </header>

      <main className="main">
        {view === "home" ? (
          <div className="home">
            <p className="brand">Murmure</p>
            <h1 className="headline">Retranscrire vos audios.</h1>
            <p className="lede">
              Importez un export Plaud, un enregistrement téléphone ou tout fichier audio —
              Murmure le transforme en note datée, cherchable. Pas d’enregistrement micro.
            </p>

            <ImportPanel busy={busy} onAudio={handleAudio} />

            <p className="mode-hint" role="status">
              {apiStatus == null
                ? "Vérification du mode transcription…"
                : apiStatus.whisperReady
                  ? "Whisper prêt — transcription réelle activée."
                  : "Mode démo — ajoutez OPENAI_API_KEY dans les Secrets Cursor pour Whisper."}
            </p>
            {statusMsg ? <p className="status-line">{statusMsg}</p> : null}
            {busy ? <div className="busy-bar" aria-hidden /> : null}
          </div>
        ) : null}

        {view === "journal" ? (
          <JournalList
            entries={filtered}
            query={query}
            onQuery={setQuery}
            onOpen={(id) => {
              setActiveId(id);
              setView("detail");
            }}
          />
        ) : null}

        {view === "detail" && active ? (
          <EntryDetail
            key={active.id}
            entry={active}
            onSave={patchActive}
            onDelete={removeActive}
            onBack={() => {
              setActiveId(null);
              setView("journal");
            }}
          />
        ) : null}

        {view === "compte" ? (
          <div className="compte">
            <p className="brand">Murmure</p>
            <h1 className="headline">Compte &amp; MEGA</h1>
            <p className="lede">
              Importez vos audios depuis MEGA, puis transcrivez-les. Sauvegarde JSON du journal
              isolée par compte.
            </p>
            <MegaPanel
              entries={entries}
              megaReady={Boolean(apiStatus?.megaReady)}
              onRestored={async (rows) => {
                await replaceAllEntries(rows);
                await refresh();
              }}
              onImportAudio={async (blob, meta) => {
                setView("home");
                await handleAudio(blob, {
                  source: meta.source,
                  fileName: meta.fileName,
                });
              }}
            />
          </div>
        ) : null}
      </main>
    </div>
  );
}
