"use client";

import { useMemo, useRef, useState } from "react";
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
  sessionDate,
  type ReportKind,
} from "../lib/report-templates";
import { readJsonResponse } from "../lib/http-json";
import { isLongReport, REPORT_MAX_CHARS, REPORT_TOO_LONG, type LongProgress } from "../lib/long-report";
import { reportWritingSource, withFullDiarization } from "../lib/report-full";
import { requestLongReport } from "../lib/long-report-client";
import type { DiaryEntry, DiarizationResult, ReportResponse } from "../lib/types";
import { formatClock, formatEntryTime } from "../lib/format";
import { coversText, hintsFrom, parseNotes, resolveNotes, sameText } from "../lib/notes-format";
import { markdownToPlainTranscript } from "../lib/text-ingest";
import { DiarizationTimeline } from "./DiarizationTimeline";
import { DocPreview } from "./DocPreview";
import { EditableNotes } from "./NotesView";
import { SessionCutBar } from "./SessionCutBar";
import { SessionPartTabs, SessionPartsPanel } from "./SessionPartsPanel";
import { ReportKindPicker } from "./ReportKindPicker";
import { ReportProgress } from "./ReportProgress";
import { SpeakerEditor } from "./SpeakerEditor";
import {
  autoCutLines,
  insertCutLine,
  moveCutLine,
  normalizeSessionSource,
  partsFromCutLines,
  removeCutLine,
  sourceForSplit,
  splitSessions,
  type SessionPart,
} from "../lib/session-parts";
import { saveEntry } from "../lib/storage";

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
  onCreated?: (id: string) => void;
};

export function EntryDetail({ entry, onSave, onDelete, onBack, onCreated }: Props) {
  const [title, setTitle] = useState(entry.title);
  const [transcript, setTranscript] = useState(entry.transcript);
  const [reportKind, setReportKind] = useState<ReportKind>(
    isReportKind(entry.reportKind) ? entry.reportKind : DEFAULT_REPORT_KIND,
  );
  const [reportMd, setReportMd] = useState(entry.reportMd ?? "");
  const [diarizationMd, setDiarizationMd] = useState(
    entry.diarizationMd?.trim()
      ? entry.diarizationMd
      : entry.diarization?.segments?.length
        ? diarizationToMarkdown(entry.diarization)
        : "",
  );
  const [diarization, setDiarization] = useState<DiarizationResult | null>(
    entry.diarization ?? null,
  );
  const [initial] = useState(() =>
    resolveNotes({
      transcript: entry.transcript,
      diarizationMd: entry.diarizationMd,
      diarization: entry.diarization,
    }),
  );
  // Frozen while typing so the layout does not switch under the cursor.
  const [linked, setLinked] = useState(initial.coversTranscript);
  const [hasDiarization, setHasDiarization] = useState(initial.from !== "transcript");
  const source = useMemo(() => {
    if (hasDiarization && !diarizationMd.trim()) {
      return { ...initial, notes: parseNotes(""), from: "markdown" as const };
    }
    return resolveNotes({ transcript, diarizationMd, diarization });
  }, [transcript, diarizationMd, diarization, hasDiarization, initial]);
  const rawNotes = useMemo(
    () => (linked ? null : parseNotes(transcript, hintsFrom(source.notes))),
    [linked, transcript, source],
  );
  // Without a report yet, read the notes before choosing a plan, as in the flow.
  const [notesFirst] = useState(!entry.reportMd?.trim());
  const [showNotes, setShowNotes] = useState(true);
  const [showRaw, setShowRaw] = useState(true);
  const [showDetails, setShowDetails] = useState(false);
  const [selectedPart, setSelectedPart] = useState(0);
  const [acceptedPart, setAcceptedPart] = useState<number | null>(null);
  const [cutLines, setCutLines] = useState<number[]>([]);
  const [cutsCustomized, setCutsCustomized] = useState(false);
  const [editReport, setEditReport] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const [writeProgress, setWriteProgress] = useState<LongProgress | null>(null);
  const writeStop = useRef<AbortController | null>(null);

  function markDirty() {
    setDirty(true);
  }

  function save(
    extra?: Partial<
      Pick<
        DiaryEntry,
        "reportKind" | "reportMd" | "diarizationMd" | "diarization" | "transcript"
      >
    >,
  ) {
    onSave({
      title: title.trim() || entry.title,
      transcript: extra?.transcript ?? transcript,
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

  function editTranscript(value: string) {
    setTranscript(value);
    markDirty();
    setCutsCustomized(false);
    setCutLines([]);
    if (reportMd) setReportMd("");
  }

  function editNotes(value: string) {
    if (!hasDiarization) {
      editTranscript(value);
      return;
    }
    setDiarizationMd(value);
    markDirty();
    setCutsCustomized(false);
    setCutLines([]);
    if (linked) editTranscript(markdownToPlainTranscript(value));
  }

  function onRenameSpeaker(speakerId: string, label: string) {
    if (!diarization) return;
    const next = renameSpeaker(diarization, speakerId, label);
    const before = diarization.speakers.find((s) => s.id === speakerId)?.label;
    const after = next.speakers.find((s) => s.id === speakerId)?.label;
    // Keep Markdown edited by hand; only swap the speaker's headings in it.
    const md =
      source.from === "markdown" && before && after
        ? diarizationMd
            .split("\n")
            .map((line) => {
              const h = line.match(/^(#{2,6}\s+)(.+?)\s*$/);
              return h && h[2] === before ? `${h[1]}${after}` : line;
            })
            .join("\n")
        : diarizationToMarkdown(next);
    let nextTranscript = transcript;
    if (linked && before && after && before !== after) {
      nextTranscript =
        source.from === "markdown" && sameText(diarizationMd, transcript)
          ? markdownToPlainTranscript(md)
          : transcript
              .split("\n")
              .map((line) =>
                line.startsWith(`${before}:`) ? `${after}${line.slice(before.length)}` : line,
              )
              .join("\n");
      setTranscript(nextTranscript);
    }
    setDiarization(next);
    setDiarizationMd(md);
    save({ diarization: next, diarizationMd: md, transcript: nextTranscript });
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
      setHasDiarization(true);
      setLinked(coversText(md, body));
      setShowNotes(true);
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

  const splitSource = sourceForSplit({ diarizationMd, transcript });
  const split = useMemo(() => splitSessions(splitSource), [splitSource]);
  const canRestoreAuto = useMemo(() => autoCutLines(splitSource).length > 0, [splitSource]);
  const customParts = cutsCustomized ? partsFromCutLines(splitSource, cutLines) : null;
  const parts =
    customParts && customParts.length > 1
      ? customParts
      : !cutsCustomized && split.multiple
        ? split.parts
        : null;
  const activeCuts = cutsCustomized ? cutLines : split.multiple ? split.cuts : [];
  const activePart = parts?.[Math.min(selectedPart, parts.length - 1)] ?? null;
  const sourceLineCount = (() => {
    const text = normalizeSessionSource(splitSource);
    return text ? text.split("\n").length : 0;
  })();

  function placeCut(line: number) {
    const next = insertCutLine(activeCuts, line, sourceLineCount);
    if (!next) return;
    setCutLines(next);
    setCutsCustomized(true);
    setAcceptedPart(null);
    setReportMd("");
  }

  function dropCut(line: number) {
    setCutLines(removeCutLine(activeCuts, line));
    setCutsCustomized(true);
    setAcceptedPart(null);
    setReportMd("");
  }

  function moveCut(from: number, to: number) {
    const next = moveCutLine(activeCuts, from, to, sourceLineCount);
    if (!next) return;
    setCutLines(next);
    setCutsCustomized(true);
    setAcceptedPart(null);
    setReportMd("");
  }

  function restoreAutoCuts() {
    setCutsCustomized(false);
    setCutLines(autoCutLines(splitSource));
    setSelectedPart(0);
    setAcceptedPart(null);
    setReportMd("");
  }

  function cutIntoParts(cuts: number[]) {
    setCutLines(cuts);
    setCutsCustomized(true);
    setSelectedPart(0);
    setAcceptedPart(null);
    setReportMd("");
  }

  async function savePartsToJournal(toSave: SessionPart[]) {
    const now = new Date().toISOString();
    let lastId = "";
    for (const part of toSave) {
      const id =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `note-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      await saveEntry({
        id,
        createdAt: now,
        updatedAt: now,
        title: part.title,
        transcript: part.transcript,
        diarizationMd: part.text.trim() || undefined,
        source: "upload",
        demoMode: entry.demoMode,
      });
      lastId = id;
    }
    setExportMsg(`${toSave.length} parties enregistrées séparément dans le journal.`);
    if (lastId) onCreated?.(lastId);
  }

  const dateOfSession = () =>
    sessionDate({
      markdown: activePart?.text ?? diarizationMd,
      transcript: activePart?.transcript ?? transcript,
      recordedAt: entry.recordedAt || entry.diarization?.createdAt,
    });

  async function generateReportMarkdown(force: boolean, partIndex?: number): Promise<string> {
    const part =
      partIndex != null && parts
        ? (parts[partIndex] ?? activePart)
        : activePart;
    if (partIndex != null) setSelectedPart(partIndex);
    const body = reportWritingSource(part?.transcript ?? transcript, part?.text ?? diarizationMd);
    if (!body) throw new Error("Aucun texte brut pour la rédaction.");

    if (!force && partIndex == null && reportMd.trim() && entry.reportKind === reportKind) {
      return reportMd.trim();
    }

    const ask = {
      transcript: body,
      title: part?.title || title.trim() || entry.title,
      createdAt: entry.createdAt,
      sessionDate: sessionDate({
        markdown: part?.text ?? diarizationMd,
        transcript: body,
        recordedAt: entry.recordedAt || entry.diarization?.createdAt,
      }),
      kind: reportKind,
    };
    let data: ReportResponse & { error?: string };
    if (isLongReport(body, reportKind)) {
      if (body.length > REPORT_MAX_CHARS) throw new Error(REPORT_TOO_LONG);
      const stop = new AbortController();
      writeStop.current = stop;
      try {
        data = await requestLongReport({ ...ask, onProgress: setWriteProgress, signal: stop.signal });
      } catch (err) {
        if (stop.signal.aborted) throw err;
        const why = err instanceof Error ? err.message : "Rédaction impossible.";
        throw new Error(`${why} Relancez la rédaction pour reprendre là où elle s’est arrêtée.`);
      } finally {
        writeStop.current = null;
        setWriteProgress(null);
      }
    } else {
      const res = await fetch("/api/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ask),
        cache: "no-store",
      });
      data = await readJsonResponse<ReportResponse & { error?: string }>(
        res,
        "Rédaction impossible",
      );
      if (!res.ok) {
        throw new Error(data.error || "Rédaction impossible.");
      }
    }
    const md = withFullDiarization(
      data.markdown?.trim() ||
        emptyReportMarkdown({
          kind: reportKind,
          title: title.trim() || entry.title,
          createdAt: entry.createdAt,
          sessionDate: sessionDate({
            markdown: part?.text ?? diarizationMd,
            transcript: part?.transcript ?? transcript,
            recordedAt: entry.recordedAt || entry.diarization?.createdAt,
          }),
          transcriptHint: body,
        }),
      body,
      reportKind,
    );
    setReportMd(md);
    setEditReport(false);
    save({ reportKind, reportMd: md });
    if (data.message) setExportMsg(data.message);
    else setExportMsg("Résultat proposé — vous pouvez le modifier puis l’enregistrer.");
    return md;
  }

  async function proposeWriting(force: boolean, partIndex?: number) {
    if (parts && acceptedPart !== (partIndex ?? Math.min(selectedPart, parts.length - 1))) {
      setExportMsg("Validez d’abord le texte de cette partie.");
      return;
    }
    setExportBusy(true);
    setExportMsg(null);
    try {
      await generateReportMarkdown(force, partIndex);
      setShowNotes(false);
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
      if (err instanceof Error && isLongReport(transcript, reportKind)) {
        setExportMsg(err.message);
        return;
      }
      const fallback = withFullDiarization(
        emptyReportMarkdown({
          kind: reportKind,
          title: title.trim() || entry.title,
          createdAt: entry.createdAt,
          sessionDate: dateOfSession(),
          transcriptHint: reportWritingSource(transcript, diarizationMd),
        }),
        reportWritingSource(transcript, diarizationMd),
        reportKind,
      );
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
      if (err instanceof Error && isLongReport(transcript, reportKind)) {
        setExportMsg(err.message);
        return;
      }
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
  const notesValue = hasDiarization ? diarizationMd : transcript;

  const notesSection = (
    <div className="detail-notes">
      {showNotes && parts ? (
        <SessionPartTabs
          parts={parts}
          selected={Math.min(selectedPart, parts.length - 1)}
          onSelect={(index) => {
            setSelectedPart(index);
            setAcceptedPart(null);
            setReportMd("");
          }}
        />
      ) : null}
      {showNotes ? (
        <SessionCutBar
          source={splitSource}
          cutLines={activeCuts}
          autoCuts={Boolean(!cutsCustomized && split.multiple)}
          customized={cutsCustomized}
          canRestoreAuto={canRestoreAuto}
          onCutAt={placeCut}
          onRemoveCut={dropCut}
          onMoveCut={moveCut}
          onRestoreAuto={restoreAutoCuts}
          onAutoCut={restoreAutoCuts}
          onCutInto={cutIntoParts}
          onRedoDetect={restoreAutoCuts}
        />
      ) : null}
      {showNotes && parts ? (
        <>
          <SessionPartsPanel
            parts={parts}
            selected={Math.min(selectedPart, parts.length - 1)}
            autoDetected={!cutsCustomized}
            accepted={acceptedPart === Math.min(selectedPart, parts.length - 1)}
            summarizeBusy={exportBusy}
            onAccept={() => setAcceptedPart(Math.min(selectedPart, parts.length - 1))}
            onTreatAsSingle={() => {
              setCutLines([]);
              setCutsCustomized(true);
              setSelectedPart(0);
              setAcceptedPart(null);
              setReportMd("");
            }}
            onSummarize={(index) => void proposeWriting(true, index)}
          />
          <button
            type="button"
            className="ghost-btn"
            onClick={() => void savePartsToJournal(parts)}
          >
            Enregistrer chaque partie dans le journal
          </button>
        </>
      ) : null}
      {showNotes && !parts ? (
        <EditableNotes
          notes={source.notes}
          fallbackTitle={title.trim() || entry.title}
          kicker={hasDiarization ? "Diarisation par interlocuteur" : undefined}
          value={notesValue}
          onChange={editNotes}
          editorLabel={
            hasDiarization
              ? "Diarisation Markdown (intégrale)"
              : `Texte brut (intégral — ${transcript.length.toLocaleString("fr-FR")} car.)`
          }
          extraActions={
            hasStructured ? (
              <button
                type="button"
                className="ghost-btn"
                aria-expanded={showDetails}
                onClick={() => setShowDetails((v) => !v)}
              >
                {showDetails ? "Masquer les détails" : "Noms et détails"}
              </button>
            ) : null
          }
        />
      ) : null}

      {showNotes && showDetails && hasStructured && diarization ? (
        <div className="diarization-panel">
          <SpeakerEditor speakers={diarization.speakers} onRename={onRenameSpeaker} />
          <DiarizationTimeline result={diarization} />
        </div>
      ) : null}

      {rawNotes && showRaw ? (
        <EditableNotes
          notes={rawNotes}
          kicker="Texte brut"
          value={transcript}
          onChange={editTranscript}
          editorLabel={`Texte brut (intégral — ${transcript.length.toLocaleString("fr-FR")} car.)`}
        />
      ) : null}
    </div>
  );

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

      {notesFirst ? notesSection : null}

      {parts && acceptedPart !== Math.min(selectedPart, parts.length - 1) ? (
        <p className="pipeline-note" data-testid="session-part-need-ok">
          Relisez tout le texte de la partie {Math.min(selectedPart, parts.length - 1) + 1}, puis
          validez-le. L’analyse sera proposée ensuite, seulement sur cette partie.
        </p>
      ) : (
        <ReportKindPicker
          value={reportKind}
          onChange={onKindChange}
          disabled={exportBusy}
          legend={parts ? "Analyse de cette partie" : "Plan de rédaction ChatGPT"}
        />
      )}

      <div className="summary-block result-propose">
        <h2>Résultat proposé — {tpl.label}</h2>
        {reportMd ? (
          <>
            <button
              type="button"
              className="ghost-btn report-toggle"
              aria-pressed={editReport}
              onClick={() => setEditReport((v) => !v)}
            >
              {editReport ? "Revenir à la lecture" : "Modifier le compte rendu"}
            </button>
            {editReport ? (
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
              <DocPreview markdown={reportMd} />
            )}
          </>
        ) : (
          <p className="result-empty">
            Pas encore de rédaction. Lancez ChatGPT pour proposer le compte
            rendu selon le plan.
          </p>
        )}
      </div>

      {writeProgress ? (
        <ReportProgress progress={writeProgress} onCancel={() => writeStop.current?.abort()} />
      ) : null}

      {exportMsg ? (
        <p className="status-line" role="status">
          {exportMsg}
        </p>
      ) : null}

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
          disabled={
            exportBusy ||
            !transcript.trim() ||
            Boolean(parts && acceptedPart !== Math.min(selectedPart, parts.length - 1))
          }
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
        {rawNotes ? (
          <button
            type="button"
            className="ghost-btn"
            onClick={() => setShowRaw((v) => !v)}
          >
            {showRaw ? "Masquer le texte brut" : "Voir le texte brut (intégral)"}
          </button>
        ) : null}
        <button
          type="button"
          className="ghost-btn"
          onClick={() => setShowNotes((v) => !v)}
        >
          {hasDiarization
            ? showNotes
              ? "Masquer la diarisation"
              : "Voir la diarisation"
            : showNotes
              ? "Masquer le texte brut"
              : "Voir le texte brut (intégral)"}
        </button>
        <button type="button" className="ghost-btn" onClick={exportText}>
          Exporter le texte brut (.txt)
        </button>
        <button
          type="button"
          className="ghost-btn"
          data-testid="redo-diarization"
          onClick={() => void runTextDiarization()}
          disabled={exportBusy || !transcript.trim()}
        >
          {exportBusy
            ? "Diarisation…"
            : hasDiarization
              ? "Refaire la diarisation"
              : "Diariser par interlocuteur"}
        </button>
        {diarizationMd.trim() || hasStructured ? (
          <>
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

      {notesFirst ? null : notesSection}
    </section>
  );
}
