"use client";

import { useState } from "react";
import {
  downloadMarkdownFile,
  plainTranscriptToMarkdown,
} from "../lib/diarize-md";
import type { DiaryEntry, DiarizeResponse } from "../lib/types";
import { formatClock, formatEntryTime } from "../lib/format";

type Props = {
  entry: DiaryEntry;
  onSave: (
    patch: Pick<DiaryEntry, "title" | "transcript" | "summary" | "diarizationMd">,
  ) => void;
  onDelete: () => void;
  onBack: () => void;
};

export function EntryDetail({ entry, onSave, onDelete, onBack }: Props) {
  const [title, setTitle] = useState(entry.title);
  const [transcript, setTranscript] = useState(entry.transcript);
  const [diarizationMd, setDiarizationMd] = useState(entry.diarizationMd ?? "");
  const [dirty, setDirty] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportMsg, setExportMsg] = useState<string | null>(null);

  function markDirty() {
    setDirty(true);
  }

  function save() {
    onSave({
      title: title.trim() || entry.title,
      transcript,
      summary: entry.summary,
      diarizationMd: diarizationMd || undefined,
    });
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

  async function ensureDiarizationMarkdown(): Promise<string> {
    const body = transcript.trim();
    if (!body) throw new Error("Aucun texte à diariser.");

    if (diarizationMd.trim()) return diarizationMd.trim();

    const res = await fetch("/api/diarize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transcript: body,
        title: title.trim() || entry.title,
        createdAt: entry.createdAt,
      }),
      cache: "no-store",
    });
    const data = (await res.json()) as DiarizeResponse & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || "Diarisation impossible.");
    }
    const md =
      data.markdown?.trim() ||
      plainTranscriptToMarkdown({
        title: title.trim() || entry.title,
        createdAt: entry.createdAt,
        transcript: body,
      });
    setDiarizationMd(md);
    onSave({
      title: title.trim() || entry.title,
      transcript,
      summary: entry.summary,
      diarizationMd: md,
    });
    setDirty(false);
    if (data.message) setExportMsg(data.message);
    return md;
  }

  async function exportDiarizationMd() {
    setExportBusy(true);
    setExportMsg(null);
    try {
      const md = await ensureDiarizationMarkdown();
      downloadMarkdownFile(title.trim() || entry.title || "note", md);
      setExportMsg("Fichier Markdown téléchargé.");
    } catch (err) {
      // Last resort: still export plain MD so the user always gets a file.
      const fallback = plainTranscriptToMarkdown({
        title: title.trim() || entry.title,
        createdAt: entry.createdAt,
        transcript: transcript.trim(),
      });
      if (transcript.trim()) {
        downloadMarkdownFile(title.trim() || entry.title || "note", fallback);
        setExportMsg(
          err instanceof Error
            ? `${err.message} — export simple téléchargé.`
            : "Export simple téléchargé.",
        );
      } else {
        window.alert(
          err instanceof Error ? err.message : "Export Markdown impossible.",
        );
      }
    } finally {
      setExportBusy(false);
    }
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
            // Transcript edit invalidates cached diarization.
            if (diarizationMd) {
              setDiarizationMd("");
            }
          }}
        />
      </label>

      {diarizationMd ? (
        <div className="summary-block diarization-preview">
          <h2>Diarisation (Markdown)</h2>
          <pre className="md-preview">{diarizationMd}</pre>
        </div>
      ) : null}

      <div className="detail-actions">
        <button
          type="button"
          className="solid-btn"
          onClick={() => void exportDiarizationMd()}
          disabled={exportBusy || !transcript.trim()}
        >
          {exportBusy
            ? "Diarisation…"
            : "Enregistrer la diarisation (.md)"}
        </button>
        <button type="button" className="ghost-btn" onClick={exportText}>
          Exporter le texte (.txt)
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
      {exportMsg ? (
        <p className="status-line" role="status">
          {exportMsg}
        </p>
      ) : null}
    </section>
  );
}
