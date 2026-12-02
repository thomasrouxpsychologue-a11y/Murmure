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
            Enregistrer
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

      <button
        type="button"
        className="danger-btn"
        onClick={() => {
          if (window.confirm("Supprimer cette note ?")) onDelete();
        }}
      >
        Supprimer
      </button>
    </section>
  );
}
