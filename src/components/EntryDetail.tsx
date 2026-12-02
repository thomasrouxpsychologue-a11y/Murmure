"use client";

import { useState } from "react";
import type { DiaryEntry } from "../lib/types";
import { formatClock, formatEntryTime } from "../lib/format";

type Props = {
  entry: DiaryEntry;
  onSave: (patch: Pick<DiaryEntry, "title" | "transcript" | "summary">) => void;
  onDelete: () => void;
  onBack: () => void;
};

export function EntryDetail({ entry, onSave, onDelete, onBack }: Props) {
  const [title, setTitle] = useState(entry.title);
  const [transcript, setTranscript] = useState(entry.transcript);
  const [dirty, setDirty] = useState(false);

  function markDirty() {
    setDirty(true);
  }

  function save() {
    onSave({ title: title.trim() || entry.title, transcript, summary: entry.summary });
    setDirty(false);
  }

  function exportText() {
    const body = transcript.trim();
    if (!body) {
      window.alert("Aucun texte à exporter.");
      return;
    }
    const safeBase = (title.trim() || entry.title || "note")
      .normalize("NFKD")
      .replace(/[^\w.-]+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 60) || "note";
    const blob = new Blob([body], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${safeBase}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const dateLabel = new Intl.DateTimeFormat("fr-FR", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(entry.createdAt));

  return (
    <section className="detail" aria-label="Détail de la note">
      <header className="detail-top">
        <button type="button" className="ghost-btn" onClick={onBack}>
          ← Journal
        </button>
        {dirty ? (
          <button type="button" className="solid-btn" onClick={save}>
            Sauver
          </button>
        ) : null}
      </header>

      <p className="detail-date">
        {dateLabel} · {formatEntryTime(entry.createdAt)}
        {entry.durationMs != null ? ` · ${formatClock(entry.durationMs)}` : ""}
      </p>

      <label className="field">
        <span>Titre</span>
        <input
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
            markDirty();
          }}
        />
      </label>

      {entry.demoMode ? (
        <p className="demo-banner" role="status">
          Entrée créée en mode démo — configurez OPENAI_API_KEY pour Whisper.
        </p>
      ) : null}

      {entry.summary ? (
        <div className="summary-block">
          <h2>Résumé</h2>
          <p>{entry.summary}</p>
        </div>
      ) : null}

      <label className="field">
        <span>Transcription</span>
        <textarea
          rows={14}
          value={transcript}
          onChange={(e) => {
            setTranscript(e.target.value);
            markDirty();
          }}
        />
      </label>

      <div className="detail-actions">
        <button type="button" className="solid-btn" onClick={exportText}>
          Exporter le texte
        </button>
        <button
          type="button"
          className="danger-btn"
          onClick={() => {
            if (window.confirm("Supprimer cette note ?")) onDelete();
          }}
        >
          Supprimer
        </button>
      </div>
    </section>
  );
}
