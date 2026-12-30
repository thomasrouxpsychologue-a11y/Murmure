"use client";

import { useState } from "react";
import { renameSpeaker } from "../lib/diarization-build";
import { downloadMarkdownFile } from "../lib/diarize-md";
import {
  diarizationToMarkdown,
  downloadDiarizationJson,
  downloadDiarizationMarkdown,
  downloadDiarizationSrt,
} from "../lib/export-diarization";
import { downloadMarkdownAsDocx } from "../lib/md-to-docx";
import {
  DEFAULT_REPORT_KIND,
  emptyReportMarkdown,
  getReportTemplate,
  isReportKind,
  type ReportKind,
} from "../lib/report-templates";
import { readJsonResponse } from "../lib/http-json";
import type { DiaryEntry, DiarizationResult, ReportResponse } from "../lib/types";
import { formatClock, formatEntryTime } from "../lib/format";
import { DiarizationTimeline } from "./DiarizationTimeline";
import { ReportKindPicker } from "./ReportKindPicker";
import { SpeakerEditor } from "./SpeakerEditor";

type Props = {
  entry: DiaryEntry;
  onSave: (
    patch: Pick<
      DiaryEntry,
      | "title"
      | "transcript"
      | "summary"
      | "diarizationMd"
      | "diarization"
      | "reportKind"
      | "reportMd"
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
  const [diarizationMd, setDiarizationMd] = useState(entry.diarizationMd ?? "");
  const [diarization, setDiarization] = useState<DiarizationResult | null>(
    entry.diarization ?? null,
  );
  const [showRaw, setShowRaw] = useState(true);
  const [showDiarization, setShowDiarization] = useState(
    Boolean(entry.diarization?.segments?.length || entry.diarizationMd),
  );
  const [dirty, setDirty] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportMsg, setExportMsg] = useState<string | null>(null);

  function markDirty() {
    setDirty(true);
  }

  function save(
    extra?: Partial<
      Pick<DiaryEntry, "reportKind" | "reportMd" | "diarizationMd" | "diarization">
    >,
  ) {
    onSave({
      title: title.trim() || entry.title,
      transcript,
      summary: entry.summary,
      diarizationMd:
        extra?.diarizationMd ?? (diarizationMd.trim() || undefined),
      diarization:
        extra && "diarization" in extra
          ? extra.diarization
          : (diarization ?? undefined),
      reportKind: extra?.reportKind ?? reportKind,
      reportMd: extra?.reportMd ?? (reportMd || undefined),
    });
    setDirty(false);
  }

  function onRenameSpeaker(speakerId: string, label: string) {
    if (!diarization) return;
    const next = renameSpeaker(diarization, speakerId, label);
    const md = diarizationToMarkdown(next);
    setDiarization(next);
    setDiarizationMd(md);
    save({ diarization: next, diarizationMd: md });
  }

  async function runTextDiarization() {
    const body = transcript.trim();
    if (!body) {
      window.alert("Aucun texte brut pour la diarisation.");
      return;
    }
    setExportBusy(true);
    setExportMsg(null);
    try {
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
      const data = await readJsonResponse<{
        markdown?: string;
        error?: string;
        message?: string;
      }>(res, "Diarisation impossible");
      if (!res.ok) {
        throw new Error(data.error || "Diarisation impossible.");
      }
      const md = data.markdown?.trim() || "";
      if (!md) throw new Error("Diarisation vide.");
      setDiarizationMd(md);
      setDiarization(null);
      setShowDiarization(true);
      save({ diarizationMd: md, diarization: undefined });
      setExportMsg(
        data.message ||
          "Diarisation par interlocuteur enregistrée (texte intégral).",
      );
    } catch (err) {
      setExportMsg(
        err instanceof Error ? err.message : "Diarisation impossible.",
      );
    } finally {
      setExportBusy(false);
    }
  }

  function exportText() {
    const body = transcript.trim();
    if (!body) {
      window.alert("Aucun texte brut à exporter.");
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
    a.download = `${safeBase}_texte-brut.txt`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function onKindChange(kind: ReportKind) {
    setReportKind(kind);
    setReportMd("");
    markDirty();
    setExportMsg(
      `Plan « ${getReportTemplate(kind).shortLabel} » — relancez la rédaction ChatGPT.`,
    );
  }

  async function generateReportMarkdown(force: boolean): Promise<string> {
    const body = transcript.trim();
    if (!body) throw new Error("Aucun texte brut pour la rédaction.");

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
    const data = await readJsonResponse<ReportResponse & { error?: string }>(
      res,
      "Rédaction impossible",
    );
    if (!res.ok) {
      throw new Error(data.error || "Rédaction impossible.");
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
    else setExportMsg("Résultat proposé — vous pouvez le modifier puis l’enregistrer.");
    return md;
  }

  async function proposeWriting(force: boolean) {
    setExportBusy(true);
    setExportMsg(null);
    try {
      await generateReportMarkdown(force);
      setShowRaw(false);
    } catch (err) {
      setExportMsg(
        err instanceof Error ? err.message : "Rédaction impossible.",
      );
    } finally {
      setExportBusy(false);
    }
  }

  async function exportReportMd() {
    setExportBusy(true);
    setExportMsg(null);
    const tpl = getReportTemplate(reportKind);
    try {
      const md = await generateReportMarkdown(false);
      downloadMarkdownFile(
        `${tpl.shortLabel}_${title.trim() || entry.title || "note"}`,
        md,
      );
      setExportMsg(`${tpl.label} enregistré (.md).`);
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

  async function readFinalDocx() {
    setExportBusy(true);
    setExportMsg(null);
    const tpl = getReportTemplate(reportKind);
    try {
      const md = reportMd.trim()
        ? reportMd.trim()
        : await generateReportMarkdown(true);
      downloadMarkdownAsDocx(
        `${tpl.shortLabel}_${title.trim() || entry.title || "note"}`,
        md,
      );
      setExportMsg(
        "Document final (.docx) prêt — ouvrez-le pour le lire (Word, Pages, etc.).",
      );
    } catch (err) {
      window.alert(
        err instanceof Error ? err.message : "Export Word impossible.",
      );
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
  const hasStructured = Boolean(diarization?.segments?.length);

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
          Mode démo — OPENAI_API_KEY manquante pour la rédaction ChatGPT.
        </p>
      ) : null}

      <p className="flow-hint">
        Fil : retranscription → texte brut → ChatGPT (plan) → résultat proposé.
      </p>

      <ReportKindPicker
        value={reportKind}
        onChange={onKindChange}
        disabled={exportBusy}
        legend="Plan de rédaction ChatGPT"
      />

      <div className="summary-block result-propose">
        <h2>Résultat proposé — {tpl.label}</h2>
        {reportMd ? (
          <label className="field">
            <span className="sr-only">Compte rendu Markdown</span>
            <textarea
              className="report-editor"
              rows={16}
              value={reportMd}
              onChange={(e) => {
                setReportMd(e.target.value);
                markDirty();
              }}
            />
          </label>
        ) : (
          <p className="result-empty">
            Pas encore de rédaction. Lancez ChatGPT pour proposer le compte
            rendu selon le plan.
          </p>
        )}
      </div>

      <div className="detail-actions">
        <button
          type="button"
          className="solid-btn"
          onClick={() => void readFinalDocx()}
          disabled={exportBusy || (!reportMd.trim() && !transcript.trim())}
        >
          {exportBusy ? "Préparation Word…" : "Lire le document final (.docx)"}
        </button>
        <button
          type="button"
          className="solid-btn"
          onClick={() => void proposeWriting(true)}
          disabled={exportBusy || !transcript.trim()}
        >
          {exportBusy
            ? "ChatGPT rédige…"
            : reportMd.trim()
              ? "Relancer la rédaction"
              : "Proposer la rédaction"}
        </button>
        <button
          type="button"
          className="ghost-btn"
          onClick={() => void exportReportMd()}
          disabled={exportBusy || !transcript.trim()}
        >
          Enregistrer aussi en Markdown (.md)
        </button>
        <button
          type="button"
          className="ghost-btn"
          onClick={() => setShowRaw((v) => !v)}
        >
          {showRaw ? "Masquer le texte brut" : "Voir le texte brut (intégral)"}
        </button>
        <button type="button" className="ghost-btn" onClick={exportText}>
          Exporter le texte brut (.txt)
        </button>
        <button
          type="button"
          className="ghost-btn"
          onClick={() => void runTextDiarization()}
          disabled={exportBusy || !transcript.trim()}
        >
          {exportBusy ? "Diarisation…" : "Diariser par interlocuteur"}
        </button>
        {diarizationMd.trim() || hasStructured ? (
          <>
            <button
              type="button"
              className="ghost-btn"
              onClick={() => setShowDiarization((v) => !v)}
            >
              {showDiarization
                ? "Masquer la diarisation"
                : "Voir la diarisation"}
            </button>
            {hasStructured ? (
              <>
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() =>
                    diarization && downloadDiarizationJson(diarization)
                  }
                >
                  Exporter diarisation (.json)
                </button>
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() =>
                    diarization && downloadDiarizationSrt(diarization)
                  }
                >
                  Exporter diarisation (.srt)
                </button>
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() =>
                    diarization && downloadDiarizationMarkdown(diarization)
                  }
                >
                  Exporter diarisation (.md)
                </button>
              </>
            ) : (
              <button
                type="button"
                className="ghost-btn"
                onClick={() =>
                  downloadMarkdownFile(
                    `diarisation_${title.trim() || entry.title || "note"}`,
                    diarizationMd,
                  )
                }
              >
                Exporter diarisation (.md)
              </button>
            )}
          </>
        ) : null}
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

      {showRaw ? (
        <label className="field">
          <span>
            Texte brut (retranscription complète
            {transcript.length
              ? ` — ${transcript.length.toLocaleString("fr-FR")} car.`
              : ""}
            )
          </span>
          <textarea
            className="raw-full-editor"
            rows={14}
            value={transcript}
            onChange={(e) => {
              setTranscript(e.target.value);
              markDirty();
              if (reportMd) setReportMd("");
            }}
          />
        </label>
      ) : null}

      {showDiarization ? (
        <div className="diarization-panel">
          <h2 className="diarization-heading">Diarisation par interlocuteur</h2>
          {hasStructured && diarization ? (
            <>
              <SpeakerEditor
                speakers={diarization.speakers}
                onRename={onRenameSpeaker}
              />
              <DiarizationTimeline result={diarization} />
            </>
          ) : diarizationMd.trim() ? (
            <label className="field">
              <span>Markdown</span>
              <textarea
                className="raw-full-editor"
                rows={12}
                value={diarizationMd}
                onChange={(e) => {
                  setDiarizationMd(e.target.value);
                  markDirty();
                }}
              />
            </label>
          ) : null}
        </div>
      ) : null}

      {exportMsg ? (
        <p className="status-line" role="status">
          {exportMsg}
        </p>
      ) : null}
    </section>
  );
}
