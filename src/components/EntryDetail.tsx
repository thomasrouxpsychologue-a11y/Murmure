"use client";

import { useState } from "react";
import { downloadMarkdownFile } from "../lib/diarize-md";
import {
  DEFAULT_REPORT_KIND,
  emptyReportMarkdown,
  getReportTemplate,
  isReportKind,
  type ReportKind,
} from "../lib/report-templates";
import type { DiaryEntry, ReportResponse } from "../lib/types";
import { formatClock, formatEntryTime } from "../lib/format";
import { ReportKindPicker } from "./ReportKindPicker";

type Props = {
  entry: DiaryEntry;
  onSave: (
    patch: Pick<
      DiaryEntry,
      "title" | "transcript" | "summary" | "diarizationMd" | "reportKind" | "reportMd"
    >,
  ) => void;
  onDelete: () => void;
  onBack: () => void;
};

export function EntryDetail({ entry, onSave, onDelete, onBack }: Props) {
  const [title, setTitle] = useState(entry.title);
  const [transcript, setTranscript] = useState(entry.transcript);
  const [reportKind, setReportKind] = useState<ReportKind>(
    isReportKind(entry.reportKind) ? entry.reportKind : DEFAULT_REPORT_KIND,
  );
  const [reportMd, setReportMd] = useState(entry.reportMd ?? "");
  const [dirty, setDirty] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportMsg, setExportMsg] = useState<string | null>(null);

  function markDirty() {
    setDirty(true);
  }

  function save(extra?: Partial<Pick<DiaryEntry, "reportKind" | "reportMd">>) {
    onSave({
      title: title.trim() || entry.title,
      transcript,
      summary: entry.summary,
      diarizationMd: entry.diarizationMd,
      reportKind: extra?.reportKind ?? reportKind,
      reportMd: extra?.reportMd ?? (reportMd || undefined),
    });
    setDirty(false);
  }

  function exportText() {
    const body = transcript.trim();
    if (!body) {
      window.alert("Aucun texte à exporter.");
      return;
    }
    const safeBase =
      (title.trim() || entry.title || "note")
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

  function onKindChange(kind: ReportKind) {
    setReportKind(kind);
    setReportMd("");
    markDirty();
    setExportMsg(
      `Modèle « ${getReportTemplate(kind).shortLabel} » — régénérez le .md pour ce plan.`,
    );
  }

  async function generateReportMarkdown(force: boolean): Promise<string> {
    const body = transcript.trim();
    if (!body) throw new Error("Aucun texte pour le compte rendu.");

    if (!force && reportMd.trim() && entry.reportKind === reportKind) {
      return reportMd.trim();
    }

    const res = await fetch("/api/report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transcript: body,
        title: title.trim() || entry.title,
        createdAt: entry.createdAt,
        kind: reportKind,
      }),
      cache: "no-store",
    });
    const data = (await res.json()) as ReportResponse & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || "Compte rendu impossible.");
    }
    const md =
      data.markdown?.trim() ||
      emptyReportMarkdown({
        kind: reportKind,
        title: title.trim() || entry.title,
        createdAt: entry.createdAt,
        transcriptHint: body,
      });
    setReportMd(md);
    save({ reportKind, reportMd: md });
    if (data.message) setExportMsg(data.message);
    return md;
  }

  async function exportReportMd(forceRegenerate: boolean) {
    setExportBusy(true);
    setExportMsg(null);
    const tpl = getReportTemplate(reportKind);
    try {
      const md = await generateReportMarkdown(forceRegenerate);
      downloadMarkdownFile(
        `${tpl.shortLabel}_${title.trim() || entry.title || "note"}`,
        md,
      );
      setExportMsg(`${tpl.label} téléchargé (.md).`);
    } catch (err) {
      const fallback = emptyReportMarkdown({
        kind: reportKind,
        title: title.trim() || entry.title,
        createdAt: entry.createdAt,
        transcriptHint: transcript.trim(),
      });
      if (transcript.trim()) {
        downloadMarkdownFile(
          `${tpl.shortLabel}_${title.trim() || entry.title || "note"}`,
          fallback,
        );
        setExportMsg(
          err instanceof Error
            ? `${err.message} — squelette téléchargé.`
            : "Squelette Markdown téléchargé.",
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

  const tpl = getReportTemplate(reportKind);

  return (
    <section className="detail" aria-label="Détail de la note">
      <header className="detail-top">
        <button type="button" className="ghost-btn" onClick={onBack}>
          ← Journal
        </button>
        {dirty ? (
          <button type="button" className="solid-btn" onClick={() => save()}>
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

      <ReportKindPicker
        value={reportKind}
        onChange={onKindChange}
        disabled={exportBusy}
        legend="Après transcription — modèle Markdown"
      />

      <label className="field">
        <span>Transcription</span>
        <textarea
          rows={14}
          value={transcript}
          onChange={(e) => {
            setTranscript(e.target.value);
            markDirty();
            if (reportMd) setReportMd("");
          }}
        />
      </label>

      {reportMd ? (
        <div className="summary-block diarization-preview">
          <h2>{tpl.label}</h2>
          <pre className="md-preview">{reportMd}</pre>
        </div>
      ) : null}

      <div className="detail-actions">
        <button
          type="button"
          className="solid-btn"
          onClick={() => void exportReportMd(false)}
          disabled={exportBusy || !transcript.trim()}
        >
          {exportBusy ? "Rédaction…" : `Enregistrer « ${tpl.shortLabel} » (.md)`}
        </button>
        <button
          type="button"
          className="ghost-btn"
          onClick={() => void exportReportMd(true)}
          disabled={exportBusy || !transcript.trim()}
        >
          Régénérer le compte rendu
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
