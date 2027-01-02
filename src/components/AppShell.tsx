"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { ImportPanel } from "./ImportPanel";
import { InterlocuteursFiles } from "./InterlocuteursFiles";
import { ImportFlowStatus, type ImportPhase } from "./ImportFlowStatus";
import { JournalList } from "./JournalList";
import { EntryDetail } from "./EntryDetail";
import { DocPreview } from "./DocPreview";
import { EditableNotes, NotesView } from "./NotesView";
import { SessionCutBar } from "./SessionCutBar";
import { SessionPartTabs, SessionPartsPanel } from "./SessionPartsPanel";
import { resolveNotes } from "../lib/notes-format";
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
import { ReportKindPicker } from "./ReportKindPicker";
import { ReportProgress } from "./ReportProgress";
import { isLongReport, REPORT_MAX_CHARS, REPORT_TOO_LONG, type LongProgress } from "../lib/long-report";
import { requestLongReport } from "../lib/long-report-client";
import { reportWritingSource, withFullDiarization } from "../lib/report-full";
import { withIdbTimeout } from "../lib/idb-timeout";
import {
  defaultTitle,
  deleteEntry,
  listEntries,
  saveEntry,
  searchEntries,
} from "../lib/storage";
import { withBackgroundRetries } from "../lib/transient-network";
import { downloadMarkdownAsDocx } from "../lib/md-to-docx";
import {
  DEFAULT_REPORT_KIND,
  emptyReportMarkdown,
  ensureReportSections,
  getReportTemplate,
  sessionDate,
  type ReportKind,
} from "../lib/report-templates";
import type {
  DiaryEntry,
  DiarizationResult,
  ReportResponse,
  StatusResponse,
} from "../lib/types";
import { readJsonResponse } from "../lib/http-json";
import {
  HANDOFF_READY_TYPE,
  HANDOFF_TYPE,
  interlocuteursAppUrl,
  isInterlocuteursOrigin,
  parseInterlocuteursHandoff,
  type InterlocuteursHandoffV1,
} from "../lib/sister-apps";
import {
  ingestInterlocuteursPayload,
  markdownToPlainTranscript,
  type IngestedText,
} from "../lib/text-ingest";

type View = "home" | "journal" | "detail" | "compte";

type Draft = {
  fileName: string;
  transcript: string;
  title: string;
  demoMode: boolean;
  demoMessage?: string;
  reportKind?: ReportKind;
  reportMd?: string;
  diarizationMd?: string;
  diarization?: DiarizationResult;
  parts?: SessionPart[];
  selectedPart?: number;
  savedParts?: boolean[];
  treatAsSingle?: boolean;
  cutLines?: number[];
  cutsCustomized?: boolean;
};

function draftSource(draft: Draft): string {
  return sourceForSplit({ diarizationMd: draft.diarizationMd, transcript: draft.transcript });
}

function draftLineCount(draft: Draft): number {
  const text = normalizeSessionSource(draftSource(draft));
  return text ? text.split("\n").length : 0;
}

function multiParts(draft: Draft | null): SessionPart[] | null {
  if (!draft?.parts || draft.treatAsSingle || draft.parts.length < 2) return null;
  return draft.parts;
}

function selectedSession(draft: Draft): SessionPart | null {
  const parts = multiParts(draft);
  if (!parts) return null;
  return parts[draft.selectedPart ?? 0] ?? parts[0] ?? null;
}

function applySplit(draft: Draft): Draft {
  const src = draftSource(draft);
  if (draft.cutsCustomized) {
    const parts = partsFromCutLines(src, draft.cutLines ?? []);
    const cutLines = (draft.cutLines ?? []).filter((n) => n > 0 && n < draftLineCount(draft));
    if (parts.length < 2) {
      return {
        ...draft,
        parts: undefined,
        selectedPart: 0,
        savedParts: undefined,
        treatAsSingle: false,
        cutLines,
        cutsCustomized: true,
      };
    }
    return {
      ...draft,
      parts,
      cutLines,
      cutsCustomized: true,
      selectedPart: Math.min(draft.selectedPart ?? 0, parts.length - 1),
      savedParts: parts.map((_, i) => Boolean(draft.savedParts?.[i])),
      treatAsSingle: false,
      title: parts[0]?.title || draft.title,
    };
  }
  const split = splitSessions(src);
  if (!split.multiple) {
    return {
      ...draft,
      parts: undefined,
      selectedPart: 0,
      savedParts: undefined,
      treatAsSingle: false,
      cutLines: [],
      cutsCustomized: false,
    };
  }
  return {
    ...draft,
    parts: split.parts,
    cutLines: split.cuts,
    cutsCustomized: false,
    selectedPart: Math.min(draft.selectedPart ?? 0, split.parts.length - 1),
    savedParts: split.parts.map((_, i) => Boolean(draft.savedParts?.[i])),
    treatAsSingle: draft.treatAsSingle ?? false,
    title: split.parts[0]?.title || draft.title,
  };
}

function currentCutLines(draft: Draft): number[] {
  if (draft.cutsCustomized) return draft.cutLines ?? [];
  if (draft.treatAsSingle) return [];
  return draft.cutLines ?? [];
}

function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `note-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export type MurmureSurface = "mobile" | "ipad" | "desktop";

const SURFACE_LABEL: Record<MurmureSurface, string> = {
  mobile: "Téléphone",
  ipad: "iPad",
  desktop: "Ordinateur",
};

const SURFACE_SWITCH: Record<MurmureSurface, [MurmureSurface, string][]> = {
  mobile: [["desktop", "Version bureau"]],
  ipad: [
    ["mobile", "Version téléphone"],
    ["desktop", "Version bureau"],
  ],
  desktop: [["mobile", "Version téléphone"]],
};

type AppShellProps = {
  /** Phone vs desktop surface (same résumé pipeline). */
  surface?: MurmureSurface;
};

export function AppShell({ surface = "mobile" }: AppShellProps) {
  const [view, setView] = useState<View>("home");
  const [entries, setEntries] = useState<DiaryEntry[]>([]);
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [importPhase, setImportPhase] = useState<ImportPhase>({ kind: "idle" });
  const [completedNotice, setCompletedNotice] = useState<string | null>(null);
  const [apiStatus, setApiStatus] = useState<StatusResponse | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [reportKind, setReportKind] = useState<ReportKind>(DEFAULT_REPORT_KIND);
  const [acceptedPart, setAcceptedPart] = useState<number | null>(null);
  const [writeBusy, setWriteBusy] = useState(false);
  const [writeProgress, setWriteProgress] = useState<LongProgress | null>(null);
  const [writeError, setWriteError] = useState<string | null>(null);
  const writeStop = useRef<AbortController | null>(null);
  const [handoffHint, setHandoffHint] = useState<string | null>(null);

  const [, startTransition] = useTransition();
  const bootStarted = useRef(false);
  const importGenRef = useRef(0);

  function announceStepDone(message: string) {
    setCompletedNotice(message);
    setStatusMsg(message);
  }

  const refresh = useCallback(async () => {
    const rows = await withIdbTimeout(() => listEntries(), 4000, "listEntries");
    startTransition(() => setEntries(rows));
  }, []);

  const ingestInterlocuteursHandoff = useCallback(
    async (handoff: InterlocuteursHandoffV1) => {
      const ingested = ingestInterlocuteursPayload(handoff);
      const split = splitSessions(
        sourceForSplit({
          diarizationMd: ingested.diarizationMd,
          transcript: ingested.transcript,
        }),
      );
      if (split.multiple) {
        const next = applySplit({
          fileName: ingested.sourceLabel,
          transcript: ingested.transcript,
          title: ingested.title.trim() || defaultTitle(new Date()),
          demoMode: false,
          diarizationMd: ingested.diarizationMd,
          diarization:
            ingested.diarization &&
            typeof ingested.diarization === "object" &&
            Array.isArray((ingested.diarization as DiarizationResult).segments)
              ? (ingested.diarization as DiarizationResult)
              : undefined,
        });
        setDraft(next);
        if (next.parts?.[0]?.kindHint) setReportKind(next.parts[0].kindHint);
        setImportPhase({
          kind: "plan",
          fileName: ingested.sourceLabel,
          transcript: ingested.transcript,
        });
        setView("home");
        announceStepDone(
          `${split.parts.length} parties détectées. Chaque partie se traite à part.`,
        );
        return;
      }
      const now = new Date().toISOString();
      const entry: DiaryEntry = {
        id: newId(),
        createdAt: handoff.createdAt || now,
        updatedAt: now,
        title: ingested.title,
        transcript: ingested.transcript,
        diarizationMd: ingested.diarizationMd,
        diarization:
          ingested.diarization &&
          typeof ingested.diarization === "object" &&
          Array.isArray(
            (ingested.diarization as DiarizationResult).segments,
          )
            ? (ingested.diarization as DiarizationResult)
            : undefined,
        recordedAt: handoff.createdAt || undefined,
        source: "upload",
        demoMode: false,
      };
      await withIdbTimeout(() => saveEntry(entry), 4000, "saveInterlocuteurs");
      await refresh();
      setActiveId(entry.id);
      setView("detail");
      setStatusMsg("Séance Interlocuteurs enregistrée dans le journal.");
      announceStepDone("Import Interlocuteurs → note créée.");
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.has("from")) {
          url.searchParams.delete("from");
          url.searchParams.delete("via");
          window.history.replaceState({}, "", url.pathname + url.search);
        }
      } catch {
        // ignore
      }
    },
    [refresh],
  );

  useEffect(() => {
    void fetch("/api/status", { cache: "no-store" })
      .then((r) => r.json())
      .then((d: StatusResponse) => setApiStatus(d))
      .catch(() =>
        setApiStatus({
          whisperReady: false,
          llmReady: false,
        }),
      );
  }, []);

  // Receive diarization from Interlocuteurs (postMessage / clipboard / file hint).
  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams(window.location.search);
    const fromInterlocuteurs = params.get("from") === "interlocuteurs";
    const via = params.get("via");

    const onMessage = (ev: MessageEvent) => {
      if (!isInterlocuteursOrigin(ev.origin)) return;
      const parsed = parseInterlocuteursHandoff(ev.data);
      if (!parsed || cancelled) return;
      void ingestInterlocuteursHandoff(parsed);
    };
    window.addEventListener("message", onMessage);

    if (fromInterlocuteurs && window.opener) {
      try {
        window.opener.postMessage(
          { type: HANDOFF_READY_TYPE },
          "*",
        );
      } catch {
        // ignore
      }
    }

    if (fromInterlocuteurs && via === "clipboard") {
      void (async () => {
        try {
          const text = await navigator.clipboard.readText();
          if (cancelled) return;
          let parsed: InterlocuteursHandoffV1 | null = null;
          try {
            parsed = parseInterlocuteursHandoff(JSON.parse(text));
          } catch {
            parsed = null;
          }
          if (parsed) await ingestInterlocuteursHandoff(parsed);
          else {
            setHandoffHint(
              "Presse-papiers sans narration Interlocuteurs — collez le texte ci-dessous ou importez un fichier.",
            );
          }
        } catch {
          if (!cancelled) {
            setHandoffHint(
              "Narration Interlocuteurs copiée — collez-la dans le champ ci-dessous, puis touchez « Utiliser ce texte ».",
            );
          }
        }
      })();
    } else if (fromInterlocuteurs && via === "file") {
      setStatusMsg(
        "Importez le fichier « …-murmure.json » téléchargé depuis Interlocuteurs (étape 1).",
      );
      setView("compte");
    }

    return () => {
      cancelled = true;
      window.removeEventListener("message", onMessage);
    };
  }, [ingestInterlocuteursHandoff]);

  const filtered = useMemo(() => searchEntries(entries, query), [entries, query]);
  const active = entries.find((e) => e.id === activeId) ?? null;

  const draftTranscript = draft?.transcript;
  const draftMd = draft?.diarizationMd;
  const draftDiarization = draft?.diarization;
  const draftPart = draft ? selectedSession(draft) : null;
  const draftNotes = useMemo(
    () =>
      draftTranscript === undefined
        ? null
        : resolveNotes({
            transcript: draftPart?.transcript ?? draftTranscript,
            diarizationMd: draftPart?.text ?? draftMd,
            diarization: draftPart ? undefined : draftDiarization,
          }).notes,
    [draftTranscript, draftMd, draftDiarization, draftPart],
  );

  /** Edit the Markdown source when there is one, so its structure follows. */
  function editDraftText(value: string) {
    if (!draft) return;
    if (draft.diarizationMd !== undefined) {
      setDraft(
        applySplit({
          ...draft,
          diarizationMd: value,
          transcript: markdownToPlainTranscript(value),
          treatAsSingle: false,
          cutsCustomized: false,
          cutLines: [],
        }),
      );
    } else {
      setDraft(
        applySplit({
          ...draft,
          transcript: value,
          treatAsSingle: false,
          cutsCustomized: false,
          cutLines: [],
        }),
      );
    }
  }

  function placeCut(line: number) {
    if (!draft) return;
    const next = insertCutLine(currentCutLines(draft), line, draftLineCount(draft));
    if (!next) return;
    setDraft(
      applySplit({
        ...draft,
        cutLines: next,
        cutsCustomized: true,
        treatAsSingle: false,
        savedParts: undefined,
        reportMd: undefined,
      }),
    );
    setAcceptedPart(null);
  }

  function dropCut(line: number) {
    if (!draft) return;
    setDraft(
      applySplit({
        ...draft,
        cutLines: removeCutLine(currentCutLines(draft), line),
        cutsCustomized: true,
        treatAsSingle: false,
        savedParts: undefined,
        reportMd: undefined,
      }),
    );
    setAcceptedPart(null);
  }

  function moveCut(from: number, to: number) {
    if (!draft) return;
    const next = moveCutLine(currentCutLines(draft), from, to, draftLineCount(draft));
    if (!next) return;
    setDraft(
      applySplit({
        ...draft,
        cutLines: next,
        cutsCustomized: true,
        treatAsSingle: false,
        savedParts: undefined,
        reportMd: undefined,
      }),
    );
    setAcceptedPart(null);
  }

  function restoreAutoCuts() {
    if (!draft) return;
    setDraft(
      applySplit({
        ...draft,
        cutsCustomized: false,
        treatAsSingle: false,
        cutLines: autoCutLines(draftSource(draft)),
        savedParts: undefined,
        reportMd: undefined,
      }),
    );
    setAcceptedPart(null);
  }

  function cutDraftInto(cuts: number[]) {
    if (!draft) return;
    setDraft(
      applySplit({
        ...draft,
        cutLines: cuts,
        cutsCustomized: true,
        treatAsSingle: false,
        savedParts: undefined,
        reportMd: undefined,
        selectedPart: 0,
      }),
    );
    setAcceptedPart(null);
  }

  /** Step 1 → 2 : text diarization ready → plan choice. */
  async function handleTextImport(ingested: IngestedText) {
    const gen = ++importGenRef.current;
    setHandoffHint(null);
    setBusy(true);
    setStatusMsg(null);
    setCompletedNotice(null);
    setImportPhase({ kind: "file", fileName: ingested.sourceLabel });
    announceStepDone("Étape terminée : diarisation texte reçue.");

    try {
      if (ingested.fromInterlocuteurs) {
        // Same path as postMessage handoff: note in journal, CR from détail.
        await ingestInterlocuteursHandoff({
          type: HANDOFF_TYPE,
          title: ingested.title,
          createdAt: ingested.recordedAt || new Date().toISOString(),
          transcript: ingested.transcript,
          diarizationMd: ingested.diarizationMd || "",
          diarization: ingested.diarization,
          source: "interlocuteurs",
        });
        setImportPhase({ kind: "done", fileName: ingested.sourceLabel });
        return;
      }

      const next = applySplit({
        fileName: ingested.sourceLabel,
        transcript: ingested.transcript,
        title: ingested.title.trim() || defaultTitle(new Date()),
        demoMode: false,
        diarizationMd: ingested.diarizationMd,
        diarization:
          ingested.diarization &&
          typeof ingested.diarization === "object" &&
          Array.isArray(
            (ingested.diarization as DiarizationResult).segments,
          )
            ? (ingested.diarization as DiarizationResult)
            : undefined,
      });
      if (gen !== importGenRef.current) return;
      setDraft(next);
      if (next.parts?.[0]?.kindHint) setReportKind(next.parts[0].kindHint);
      setImportPhase({
        kind: "plan",
        fileName: ingested.sourceLabel,
        transcript: ingested.transcript,
      });
      announceStepDone(
        next.parts && next.parts.length > 1
          ? `Étape terminée : ${next.parts.length} parties détectées. Choisissez une partie, puis le plan.`
          : "Étape terminée : texte prêt. Choisissez le plan.",
      );
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Import texte impossible.";
      setImportPhase({ kind: "error", fileName: ingested.sourceLabel, reason: msg });
      setStatusMsg(msg);
    } finally {
      setBusy(false);
    }
  }

  async function saveRawTranscriptOnly() {
    if (!draft?.transcript.trim()) return;
    const parts = multiParts(draft);
    const now = new Date();
    if (parts) {
      let lastId = "";
      for (const part of parts) {
        const entry: DiaryEntry = {
          id: newId(),
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
          title: part.title,
          transcript: part.transcript,
          diarizationMd: part.text.trim() || undefined,
          source: "upload",
          demoMode: draft.demoMode,
        };
        await withIdbTimeout(() => saveEntry(entry), 4000, "saveRawPart");
        lastId = entry.id;
      }
      await refresh();
      announceStepDone(
        `${parts.length} parties enregistrées séparément dans le journal.`,
      );
      setActiveId(lastId);
      setView("journal");
      setDraft(null);
      setImportPhase({ kind: "done", fileName: draft.fileName });
      return;
    }
    const entry: DiaryEntry = {
      id: newId(),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      title: draft.title,
      transcript: draft.transcript,
      diarizationMd: draft.diarizationMd?.trim() || undefined,
      diarization: draft.diarization,
      source: "upload",
      demoMode: draft.demoMode,
    };
    await withIdbTimeout(() => saveEntry(entry), 4000, "saveRawEntry");
    await refresh();
    announceStepDone("Texte brut enregistré dans le journal (totalité).");
    setActiveId(entry.id);
    setView("detail");
    setDraft(null);
    setImportPhase({ kind: "done", fileName: entry.title });
  }

  function backToPlan() {
    if (!draft) return;
    setWriteError(null);
    setCompletedNotice(null);
    setStatusMsg(null);
    setImportPhase({ kind: "plan", fileName: draft.fileName, transcript: draft.transcript });
  }

  function writingSlice(current: Draft) {
    const part = selectedSession(current);
    return {
      transcript: part?.transcript ?? current.transcript,
      title: part?.title ?? current.title,
      markdown: part?.text ?? current.diarizationMd,
    };
  }

  /** Step 3 → 4 : plan chosen, ChatGPT writes, show docx preview. */
  async function runPlanAndShowDocx(partIndex?: number) {
    if (!draft?.transcript.trim()) return;
    if (multiParts(draft) && acceptedPart !== (partIndex ?? draft.selectedPart ?? 0)) return;
    const current =
      partIndex == null ? draft : { ...draft, selectedPart: partIndex, reportMd: undefined };
    if (partIndex != null) setDraft(current);
    const slice = writingSlice(current);
    const source = reportWritingSource(slice.transcript, slice.markdown);
    if (!source) return;
    const tpl = getReportTemplate(reportKind);
    setWriteBusy(true);
    setImportPhase({
      kind: "docx",
      fileName: draft.fileName,
      planLabel: tpl.shortLabel,
      writing: true,
    });
    announceStepDone(
      selectedSession(current)
        ? `Étape terminée : plan « ${tpl.shortLabel} » choisi pour « ${slice.title} ».`
        : `Étape terminée : plan « ${tpl.shortLabel} » choisi.`,
    );

    let markdown = "";
    const date = sessionDate({ markdown: slice.markdown, transcript: slice.transcript });
    if (isLongReport(source, reportKind)) {
      const stop = new AbortController();
      writeStop.current = stop;
      setWriteError(null);
      try {
        const rData = await requestLongReport({
          transcript: source,
          title: slice.title,
          createdAt: new Date().toISOString(),
          sessionDate: date,
          kind: reportKind,
          onProgress: setWriteProgress,
          signal: stop.signal,
        });
        setDraft({ ...current, reportKind, reportMd: withFullDiarization(rData.markdown, source, reportKind) });
        setImportPhase({ kind: "docx", fileName: draft.fileName, planLabel: tpl.shortLabel, writing: false });
        announceStepDone("Étape terminée : document prêt — affichez / relisez.");
      } catch (err) {
        if (stop.signal.aborted) {
          backToPlan();
        } else {
          setWriteError(err instanceof Error ? err.message : "Rédaction impossible.");
          setImportPhase({ kind: "docx", fileName: draft.fileName, planLabel: tpl.shortLabel, failed: true });
          setCompletedNotice(null);
          setStatusMsg(null);
        }
      } finally {
        writeStop.current = null;
        setWriteProgress(null);
        setWriteBusy(false);
      }
      return;
    }
    try {
      const rRes = await withBackgroundRetries(
        async () => {
          try {
            return await fetch("/api/report", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                transcript: source,
                title: slice.title,
                createdAt: new Date().toISOString(),
                sessionDate: date,
                kind: reportKind,
              }),
              cache: "no-store",
            });
          } catch (err) {
            throw err instanceof Error ? err : new TypeError("Failed to fetch");
          }
        },
        { maxAttempts: 3 },
      );
      if (rRes.status === 413) {
        throw new Error(
          "Texte trop volumineux pour un seul envoi (413). Raccourcissez la diarisation ou découpez-la.",
        );
      }
      if (rRes.ok) {
        const rData = await readJsonResponse<ReportResponse>(
          rRes,
          "Rédaction impossible",
        );
        markdown = rData.markdown?.trim()
          ? withFullDiarization(ensureReportSections(rData.markdown, reportKind), source, reportKind)
          : "";
      }
    } catch (err) {
      if (err instanceof Error && /413|trop volumineux/i.test(err.message)) {
        setStatusMsg(err.message);
      }
      // fallback below
    }
    if (!markdown) {
      markdown = withFullDiarization(
        emptyReportMarkdown({
          kind: reportKind,
          title: slice.title,
          createdAt: new Date().toISOString(),
          sessionDate: date,
          transcriptHint: source,
        }),
        source,
        reportKind,
      );
    }

    setDraft({ ...current, reportKind, reportMd: markdown });
    setImportPhase({
      kind: "docx",
      fileName: current.fileName,
      planLabel: tpl.shortLabel,
      writing: false,
    });
    announceStepDone("Étape terminée : document prêt — affichez / relisez.");
    setWriteBusy(false);
  }

  /** Step 5 : validate and save to journal. */
  async function validateAndSave() {
    if (!draft?.reportMd?.trim()) return;
    const tpl = getReportTemplate(draft.reportKind || reportKind);
    setImportPhase({
      kind: "save",
      fileName: draft.fileName,
      planLabel: tpl.shortLabel,
    });
    const now = new Date();
    const part = selectedSession(draft);
    const entry: DiaryEntry = {
      id: newId(),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      title: part?.title ?? draft.title,
      transcript: part?.transcript ?? draft.transcript,
      diarizationMd: (part?.text ?? draft.diarizationMd)?.trim() || undefined,
      diarization: part ? undefined : draft.diarization,
      reportKind: draft.reportKind || reportKind,
      reportMd: draft.reportMd,
      source: "upload",
      demoMode: draft.demoMode,
    };
    await withIdbTimeout(() => saveEntry(entry), 4000, "saveEntry");
    await refresh();
    const parts = multiParts(draft);
    if (parts) {
      const savedParts = parts.map((_, i) =>
        i === (draft.selectedPart ?? 0) ? true : Boolean(draft.savedParts?.[i]),
      );
      const nextUnsaved = savedParts.findIndex((done) => !done);
      if (nextUnsaved >= 0) {
        setDraft({
          ...draft,
          savedParts,
          selectedPart: nextUnsaved,
          reportMd: undefined,
          reportKind: undefined,
        });
        const hint = parts[nextUnsaved]?.kindHint;
        if (hint) setReportKind(hint);
        setImportPhase({
          kind: "plan",
          fileName: draft.fileName,
          transcript: draft.transcript,
        });
        announceStepDone(
          `Partie ${(draft.selectedPart ?? 0) + 1} enregistrée. Passez à la partie ${nextUnsaved + 1}.`,
        );
        return;
      }
    }
    setImportPhase({
      kind: "done",
      fileName: draft.fileName,
      planLabel: tpl.shortLabel,
    });
    announceStepDone("Étape terminée : validé et enregistré dans le journal.");
    setActiveId(entry.id);
    setView("detail");
    setDraft(null);
  }

  function cancelBusyImport() {
    importGenRef.current += 1;
    setBusy(false);
    setWriteBusy(false);
    setDraft(null);
    setImportPhase({ kind: "idle" });
    setCompletedNotice(null);
    setStatusMsg("Annulé — recommencez à l’étape 1 (import texte).");
  }

  // Long notes scroll with the page: start each new step at its top.
  const phaseKind = importPhase.kind;
  useEffect(() => {
    if (phaseKind === "docx" || phaseKind === "save") window.scrollTo(0, 0);
  }, [phaseKind]);
  useEffect(() => {
    if (view === "detail") window.scrollTo(0, 0);
  }, [view, activeId]);

  useEffect(() => {
    if (bootStarted.current) return;
    bootStarted.current = true;
    void (async () => {
      try {
        await refresh();
      } catch {
        // keep empty list
      }
    })();
  }, [refresh]);

  async function patchActive(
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

  function downloadLocalBackup() {
    const payload = {
      format: "murmure-backup-v1",
      exportedAt: new Date().toISOString(),
      entries,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `murmure-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setStatusMsg("Fichier JSON téléchargé.");
  }

  async function importInterlocuteursFile(file: File) {
    try {
      const text = await file.text();
      const json = JSON.parse(text) as unknown;
      const handoff = parseInterlocuteursHandoff(json);
      if (!handoff) {
        setStatusMsg(
          "Fichier non reconnu. Attendu : export « Enregistrer dans Murmure » depuis Interlocuteurs.",
        );
        return;
      }
      await ingestInterlocuteursHandoff(handoff);
    } catch (err) {
      setStatusMsg(
        err instanceof Error
          ? err.message
          : "Import Interlocuteurs impossible.",
      );
    }
  }

  const showFileStep =
    importPhase.kind === "idle" ||
    importPhase.kind === "file" ||
    importPhase.kind === "error" ||
    importPhase.kind === "done";
  const tpl = getReportTemplate(reportKind);
  const writeSlice = draft ? writingSlice(draft) : null;
  const tooLong = reportWritingSource(writeSlice?.transcript ?? "", writeSlice?.markdown).length > REPORT_MAX_CHARS;
  const partsNow = multiParts(draft);
  const draftSplitSource = useMemo(
    () =>
      draftTranscript === undefined
        ? ""
        : sourceForSplit({ diarizationMd: draftMd, transcript: draftTranscript }),
    [draftMd, draftTranscript],
  );
  const draftAutoCutCount = useMemo(
    () => (draftSplitSource ? autoCutLines(draftSplitSource).length : 0),
    [draftSplitSource],
  );

  return (
    <div className={`shell shell-${surface}`}>
      <div className="atmosphere" aria-hidden />

      <header className="topbar">
        <nav className="tabs" aria-label="Navigation">
          <button
            type="button"
            className={view === "home" ? "tab is-active" : "tab"}
            onClick={() => setView("home")}
          >
            Fil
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
            <div
              className={`home home-${surface}${showFileStep ? "" : " has-draft"}${partsNow && importPhase.kind === "plan" ? " has-parts" : ""}`}
            >
            <nav className="surface-nav" aria-label="Surface">
              <Link href="/" className="nav-home">
                Murmure
              </Link>
              <span className="nav-sep" aria-hidden>
                /
              </span>
              <span className="nav-current">
                {SURFACE_LABEL[surface]}
              </span>
              {SURFACE_SWITCH[surface].map(([to, label]) => (
                <Link key={to} href={`/${to}`} className="nav-switch">
                  {label}
                </Link>
              ))}
              <a
                href={interlocuteursAppUrl(`/${surface}`)}
                className="nav-switch nav-sister"
                target="_blank"
                rel="noopener noreferrer"
              >
                Interlocuteurs · diarisation
              </a>
            </nav>
            <p className="brand">Murmure</p>
            <h1 className="headline">Résumé</h1>
            <p className="lede">
              1 diarisation texte → 2 texte prêt → 3 plan → 4 document → 5
              validation. Pas d’audio — l’étape 1 se fait dans Interlocuteurs.
            </p>
            <p className="lede sister-lede">
              Diarisation Plaud :{" "}
              <a
                className="sister-link"
                href={interlocuteursAppUrl(surface === "ipad" ? "/ipad" : "/mobile")}
                target="_blank"
                rel="noopener noreferrer"
              >
                Ouvrir Interlocuteurs
              </a>
            </p>

            <ImportFlowStatus
              phase={importPhase}
              completedNotice={completedNotice}
            />

            {showFileStep && handoffHint ? (
              <p className="step-complete-toast handoff-hint" role="status">
                {handoffHint}
              </p>
            ) : null}

            {showFileStep ? (
              <ImportPanel
                busy={busy}
                onText={(ingested) => void handleTextImport(ingested)}
                onCancelBusy={cancelBusyImport}
              >
                <InterlocuteursFiles
                  surface={surface}
                  disabled={busy}
                  onPick={ingestInterlocuteursHandoff}
                />
              </ImportPanel>
            ) : null}

            {importPhase.kind === "plan" && draft && draftNotes ? (
              <section
                className="pipeline-panel pipeline-split"
                aria-label="3. Choix du plan"
              >
                <div className="pipeline-main">
                  {partsNow ? (
                    <SessionPartTabs
                      parts={partsNow}
                      selected={draft.selectedPart ?? 0}
                      saved={draft.savedParts}
                      onSelect={(index) => {
                        const hint = partsNow[index]?.kindHint;
                        setDraft({ ...draft, selectedPart: index, reportMd: undefined });
                        setAcceptedPart(null);
                        if (hint) setReportKind(hint);
                      }}
                    />
                  ) : null}
                  <p className="pipeline-step-label">2 — Texte (intégral)</p>
                  <SessionCutBar
                    source={draftSplitSource}
                    cutLines={currentCutLines(draft)}
                    autoCuts={Boolean(draft.parts && draft.parts.length > 1 && !draft.cutsCustomized)}
                    customized={Boolean(draft.cutsCustomized)}
                    canRestoreAuto={draftAutoCutCount > 0}
                    onCutAt={placeCut}
                    onRemoveCut={dropCut}
                    onMoveCut={moveCut}
                    onRestoreAuto={restoreAutoCuts}
                    onAutoCut={restoreAutoCuts}
                    onCutInto={cutDraftInto}
                    onRedoDetect={restoreAutoCuts}
                  />
                  {partsNow ? (
                    <>
                      <SessionPartsPanel
                        parts={partsNow}
                        selected={draft.selectedPart ?? 0}
                        saved={draft.savedParts}
                        autoDetected={!draft.cutsCustomized}
                        accepted={acceptedPart === (draft.selectedPart ?? 0)}
                        summarizeBusy={writeBusy}
                        onAccept={() => setAcceptedPart(draft.selectedPart ?? 0)}
                        onTreatAsSingle={() => {
                          setAcceptedPart(null);
                          setDraft(
                            applySplit({
                              ...draft,
                              treatAsSingle: true,
                              selectedPart: 0,
                              cutLines: [],
                              cutsCustomized: true,
                            }),
                          );
                        }}
                        onSummarize={(index) => {
                          void runPlanAndShowDocx(index);
                        }}
                      />
                      <details className="session-source">
                        <summary>Modifier le texte importé</summary>
                        <label className="field">
                          <span>Texte complet</span>
                          <textarea
                            className="raw-full-editor notes-editor"
                            rows={12}
                            value={draft.diarizationMd ?? draft.transcript}
                            onChange={(e) => editDraftText(e.target.value)}
                          />
                        </label>
                      </details>
                    </>
                  ) : (
                    <EditableNotes
                      notes={draftNotes}
                      fallbackTitle={draft.title}
                      value={draft.diarizationMd ?? draft.transcript}
                      onChange={editDraftText}
                      editorLabel="Texte complet"
                      extraActions={
                        <a href="#choix-du-plan" className="ghost-btn jump-to-plan">
                          Choisir le plan ↓
                        </a>
                      }
                    />
                  )}
                  <p className="pipeline-note">
                    {partsNow
                      ? `${partsNow.length} parties distinctes. Le compte rendu ne lit que la partie choisie`
                      : "Totalité du texte conservée"}
                    {draft.transcript.length
                      ? ` (${(writeSlice?.transcript ?? draft.transcript).length.toLocaleString("fr-FR")} caractères)`
                      : ""}
                    {draft.diarizationMd
                      ? " · diarisation Markdown jointe"
                      : ""}
                    .
                  </p>
                  <button
                    type="button"
                    className="ghost-btn"
                    onClick={() => void saveRawTranscriptOnly()}
                  >
                    {partsNow
                      ? "Enregistrer chaque partie dans le journal"
                      : "Enregistrer le texte brut dans le journal"}
                  </button>
                </div>
                <aside className="pipeline-aside" id="choix-du-plan">
                  <p className="pipeline-step-label">3 — Choix du plan</p>
                  {partsNow && acceptedPart !== (draft.selectedPart ?? 0) ? (
                    <p className="pipeline-note" data-testid="session-part-need-ok">
                      Relisez tout le texte de la partie {(draft.selectedPart ?? 0) + 1}, puis
                      validez-le. L’analyse sera proposée ensuite, seulement sur cette partie.
                    </p>
                  ) : (
                    <>
                      {partsNow ? (
                        <p className="pipeline-note">
                          Analyse de la partie {(draft.selectedPart ?? 0) + 1} —{" "}
                          {partsNow[draft.selectedPart ?? 0]?.title}. Elle ne lit que le texte de
                          cette partie.
                        </p>
                      ) : null}
                      <ReportKindPicker
                        value={reportKind}
                        onChange={setReportKind}
                        disabled={writeBusy}
                        legend={partsNow ? "Analyse de cette partie" : "Modèle de compte rendu"}
                      />
                      {tooLong ? (
                        <p className="form-error" role="alert">
                          {REPORT_TOO_LONG}
                        </p>
                      ) : null}
                      <button
                        type="button"
                        className="solid-btn"
                        disabled={writeBusy || tooLong}
                        onClick={() => void runPlanAndShowDocx()}
                      >
                        {writeBusy
                          ? "Rédaction…"
                          : partsNow
                            ? `Rédiger « ${tpl.shortLabel} » pour cette partie → document`
                            : `Rédiger « ${tpl.shortLabel} » → document`}
                      </button>
                    </>
                  )}
                </aside>
              </section>
            ) : null}

            {importPhase.kind === "docx" && draft ? (
              <section className="pipeline-panel" aria-label="4. Affichage docx">
                <p className="pipeline-step-label">4 — Affichage du document</p>
                {writeError ? (
                  <>
                    <p className="form-error" role="alert">
                      {writeError} Les parties déjà lues sont gardées tant que cette page reste ouverte.
                    </p>
                    <button type="button" className="solid-btn" onClick={() => void runPlanAndShowDocx()}>
                      Réessayer
                    </button>
                    <button type="button" className="ghost-btn" onClick={backToPlan}>
                      ← Revenir au choix du plan
                    </button>
                  </>
                ) : importPhase.writing || !draft.reportMd ? (
                  <>
                    <p className="lede">Rédaction ChatGPT en cours…</p>
                    {writeProgress ? (
                      <ReportProgress progress={writeProgress} onCancel={() => writeStop.current?.abort()} />
                    ) : null}
                  </>
                ) : (
                  <>
                    {draftNotes ? (
                      <NotesView
                        notes={draftNotes}
                        fallbackTitle={writeSlice?.title ?? draft.title}
                        kicker="Diarisation intégrale"
                      />
                    ) : null}
                    <DocPreview markdown={draft.reportMd} />
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() =>
                        downloadMarkdownAsDocx(
                          `${getReportTemplate(draft.reportKind || reportKind).shortLabel}_${writeSlice?.title ?? draft.title}`,
                          draft.reportMd!,
                        )
                      }
                    >
                      Télécharger aussi en .docx
                    </button>
                    <button
                      type="button"
                      className="solid-btn"
                      onClick={() => {
                        const t = getReportTemplate(draft.reportKind || reportKind);
                        setImportPhase({
                          kind: "save",
                          fileName: draft.fileName,
                          planLabel: t.shortLabel,
                        });
                        announceStepDone(
                          "Étape terminée : document relu. Validez pour enregistrer.",
                        );
                      }}
                    >
                      Continuer → validation
                    </button>
                  </>
                )}
              </section>
            ) : null}

            {importPhase.kind === "save" && draft?.reportMd ? (
              <section className="pipeline-panel" aria-label="5. Validation">
                <p className="pipeline-step-label">5 — Validation et enregistrement</p>
                <DocPreview markdown={draft.reportMd} />
                <button
                  type="button"
                  className="solid-btn"
                  onClick={() => void validateAndSave()}
                >
                  Valider et enregistrer
                </button>
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => {
                    const t = getReportTemplate(draft.reportKind || reportKind);
                    setImportPhase({
                      kind: "docx",
                      fileName: draft.fileName,
                      planLabel: t.shortLabel,
                      writing: false,
                    });
                  }}
                >
                  ← Revoir le document
                </button>
              </section>
            ) : null}

            {importPhase.kind === "done" ? (
              <button
                type="button"
                className="solid-btn"
                onClick={() => {
                  setImportPhase({ kind: "idle" });
                  setCompletedNotice(null);
                  setDraft(null);
                }}
              >
                Nouvelle diarisation (étape 1)
              </button>
            ) : null}

            <p className="mode-hint" role="status">
              {apiStatus == null
                ? "Vérification du mode…"
                : apiStatus.llmReady
                  ? "Rédaction IA prête."
                  : "Mode démo — OPENAI_API_KEY manquante."}
            </p>
            {busy || writeBusy ? <div className="busy-bar" aria-hidden /> : null}
            {apiStatus?.buildId ? (
              <p className="build-chip">build {apiStatus.buildId}</p>
            ) : null}
            {statusMsg ? <p className="status-line">{statusMsg}</p> : null}
          </div>
        ) : null}

        {view === "journal" || view === "detail" ? (
          <div
            className={
              view === "detail" && active
                ? "journal-layout is-split"
                : "journal-layout"
            }
          >
            <div className="journal-pane">
              <JournalList
                entries={filtered}
                query={query}
                onQuery={setQuery}
                activeId={view === "detail" ? activeId : null}
                onOpen={(id) => {
                  setActiveId(id);
                  setView("detail");
                }}
              />
            </div>
            {view === "detail" && active ? (
              <div className="detail-pane">
                <EntryDetail
                  key={active.id}
                  entry={active}
                  onSave={patchActive}
                  onDelete={removeActive}
                  onCreated={(id) => {
                    void refresh().then(() => {
                      setActiveId(id);
                      setView("detail");
                    });
                  }}
                  onBack={() => {
                    setActiveId(null);
                    setView("journal");
                  }}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {view === "compte" ? (
          <div className="compte">
            <p className="brand">Murmure</p>
            <h1 className="headline">Compte</h1>
            <p className="lede">
              Les notes restent sur cet appareil. Exportez un JSON pour une copie
              locale.
            </p>
            <button
              type="button"
              className="btn-primary"
              onClick={downloadLocalBackup}
            >
              Télécharger le journal (JSON)
            </button>
            <p className="lede" style={{ marginTop: "1.25rem" }}>
              Importer une séance diarisée depuis{" "}
              <a
                className="sister-link"
                href={interlocuteursAppUrl()}
                target="_blank"
                rel="noopener noreferrer"
              >
                Interlocuteurs
              </a>{" "}
              (fichier <code>…-murmure.json</code>).
            </p>
            <label className="ghost-btn" style={{ display: "inline-block" }}>
              Importer JSON Interlocuteurs
              <input
                type="file"
                accept="application/json,.json"
                className="file-input"
                style={{ display: "none" }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) void importInterlocuteursFile(f);
                }}
              />
            </label>
            {statusMsg ? <p className="status-line">{statusMsg}</p> : null}
          </div>
        ) : null}
      </main>
    </div>
  );
}
