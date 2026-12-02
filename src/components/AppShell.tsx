"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { ImportPanel } from "./ImportPanel";
import { ImportFlowStatus, type ImportPhase } from "./ImportFlowStatus";
import { JournalList } from "./JournalList";
import { EntryDetail } from "./EntryDetail";
import { materializeAudioFile, displayTitleFromFileName } from "../lib/audio-file";
import {
  prepareClientWhisperParts,
  shouldClientSplit,
  UPLOAD_MAX_BYTES,
  CHUNK_PART_BYTES,
  CHUNK_RETRY_BYTES,
  WHISPER_MAX_BYTES,
} from "../lib/client-audio-chunk";
import {
  clearAllImportJobs,
  clearImportJob,
  loadActiveImportJob,
  saveImportJob,
  updateImportJobProgress,
  type PersistedImportJob,
} from "../lib/import-job";
import {
  defaultTitle,
  deleteEntry,
  listEntries,
  saveEntry,
  searchEntries,
} from "../lib/storage";
import {
  isTransientNetworkError,
  withBackgroundRetries,
} from "../lib/transient-network";
import { downloadMarkdownAsDocx } from "../lib/md-to-docx";
import {
  DEFAULT_REPORT_KIND,
  emptyReportMarkdown,
  ensureReportSections,
  getReportTemplate,
  type ReportKind,
} from "../lib/report-templates";
import type {
  DiaryEntry,
  ReportResponse,
  StatusResponse,
  TranscribeResponse,
} from "../lib/types";
import { withScreenWakeLock } from "../lib/wake-lock";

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
  const [importPhase, setImportPhase] = useState<ImportPhase>({ kind: "idle" });
  const [completedNotice, setCompletedNotice] = useState<string | null>(null);
  const [lastReportDocx, setLastReportDocx] = useState<{
    title: string;
    markdown: string;
  } | null>(null);
  const [apiStatus, setApiStatus] = useState<StatusResponse | null>(null);
  const [reportKind, setReportKind] = useState<ReportKind>(DEFAULT_REPORT_KIND);
  const reportKindRef = useRef<ReportKind>(DEFAULT_REPORT_KIND);

  function announceStepDone(message: string) {
    setCompletedNotice(message);
    setStatusMsg(message);
  }
  const [, startTransition] = useTransition();
  const resumeStarted = useRef(false);
  const busyRef = useRef(false);
  const resumingRef = useRef(false);
  const importPhaseRef = useRef<ImportPhase>({ kind: "idle" });
  importPhaseRef.current = importPhase;

  const refresh = useCallback(async () => {
    const rows = await listEntries();
    startTransition(() => setEntries(rows));
  }, []);

  useEffect(() => {
    void refresh();
    void fetch("/api/status", { cache: "no-store" })
      .then((r) => r.json())
      .then((d: StatusResponse) => setApiStatus(d))
      .catch(() =>
        setApiStatus({
          whisperReady: false,
          llmReady: false,
        }),
      );
  }, [refresh]);

  const filtered = useMemo(() => searchEntries(entries, query), [entries, query]);
  const active = entries.find((e) => e.id === activeId) ?? null;

  async function postTranscribe(file: File): Promise<TranscribeResponse> {
    // Materialize bytes once so retries don't depend on a consumed stream.
    const bytes = await file.arrayBuffer();
    const type = file.type || "application/octet-stream";
    const name = file.name || "audio.bin";

    return withBackgroundRetries(
      async () => {
        const form = new FormData();
        form.append("audio", new File([bytes], name, { type }));
        let res: Response;
        try {
          res = await fetch("/api/transcribe", {
            method: "POST",
            body: form,
            // keepalive helps tiny requests only; audio is too large — omit.
            cache: "no-store",
          });
        } catch (err) {
          // Surface as Error so withBackgroundRetries can classify it.
          throw err instanceof Error
            ? err
            : new TypeError("Failed to fetch");
        }
        const rawBody = await res.text();
        let data: TranscribeResponse & { error?: string; detail?: string };
        try {
          data = JSON.parse(rawBody) as TranscribeResponse & {
            error?: string;
            detail?: string;
          };
        } catch {
          if (res.status === 413) {
            throw new Error(
              "Fichier trop lourd pour un seul envoi (413). Nouvel essai avec découpage…",
            );
          }
          const gateway =
            res.status === 502 || res.status === 504 || res.status === 524;
          // Empty / HTML body often means the connection dropped mid-flight.
          if (!res.ok && (gateway || !rawBody.trim())) {
            throw new TypeError(`Load failed (${res.status})`);
          }
          throw new Error(
            res.ok
              ? "Réponse serveur illisible."
              : gateway
                ? `Serveur indisponible (${res.status}). Nouvel essai avec découpage plus court…`
                : `Serveur indisponible (${res.status}). Réessayez dans un moment.`,
          );
        }
        if (!res.ok) {
          if (res.status === 413) {
            throw new Error(
              data.error ||
                "Fichier trop lourd pour un seul envoi (413). Nouvel essai avec découpage…",
            );
          }
          if (res.status === 502 || res.status === 504 || res.status === 524) {
            throw new TypeError(`Load failed (${res.status})`);
          }
          const reason = [data.error, data.detail].filter(Boolean).join(" — ");
          throw new Error(reason || `Transcription impossible (${res.status})`);
        }
        if (!data.text?.trim()) {
          throw new Error("Aucun texte renvoyé par la transcription.");
        }
        return data;
      },
      {
        maxAttempts: 8,
        onWaiting: ({ hidden }) => {
          setImportPhase((prev) => {
            if (prev.kind !== "transcribe") {
              return {
                kind: "transcribe",
                fileName: name,
                background: hidden,
                note: hidden
                  ? "Connexion interrompue en arrière-plan — reprise automatique…"
                  : "Nouvel essai silencieux…",
              };
            }
            return {
              ...prev,
              background: hidden,
              note: hidden
                ? "Connexion interrompue en arrière-plan — reprise automatique…"
                : "Nouvel essai silencieux…",
            };
          });
        },
      },
    );
  }

  async function finishEntry(opts: {
    label: string;
    fullText: string;
    demoMode?: boolean;
    demoMessage?: string;
    chunked: boolean;
    partCount: number;
    durationMs?: number;
    fileName?: string;
    audioMimeType?: string;
    jobId?: string;
  }) {
    let reportMd: string | undefined;
    const kind = reportKindRef.current;
    const tpl = getReportTemplate(kind);
    const titleFromFile = displayTitleFromFileName(opts.fileName);
    const now = new Date();
    const entryTitle = titleFromFile || defaultTitle(now);

    announceStepDone("Étape terminée : texte brut prêt.");

    // Fil : texte brut → ChatGPT rédige selon le plan → résultat proposé.
    if (opts.fullText.length >= 20) {
      setImportPhase({
        kind: "write",
        fileName: opts.label,
        planLabel: tpl.shortLabel,
      });
      try {
        const rRes = await withBackgroundRetries(
          async () => {
            try {
              return await fetch("/api/report", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  transcript: opts.fullText,
                  title: entryTitle,
                  createdAt: now.toISOString(),
                  kind,
                }),
                cache: "no-store",
              });
            } catch (err) {
              throw err instanceof Error ? err : new TypeError("Failed to fetch");
            }
          },
          { maxAttempts: 2 },
        );
        if (rRes.ok) {
          const rData = (await rRes.json()) as ReportResponse;
          if (rData.markdown?.trim()) {
            reportMd = ensureReportSections(rData.markdown, kind);
          }
        }
      } catch {
        reportMd = emptyReportMarkdown({
          kind,
          title: entryTitle,
          createdAt: now.toISOString(),
          transcriptHint: opts.fullText,
        });
      }
      announceStepDone(`Étape terminée : rédaction « ${tpl.shortLabel} » prête.`);
    }

    const entry: DiaryEntry = {
      id: newId(),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      title: entryTitle,
      transcript: opts.fullText,
      reportKind: kind,
      reportMd,
      durationMs: opts.durationMs,
      source: "upload",
      demoMode: Boolean(opts.demoMode),
      audioMimeType: opts.audioMimeType,
    };
    await saveEntry(entry);
    if (opts.jobId) {
      try {
        await clearImportJob(opts.jobId);
      } catch {
        // ignore
      }
    }
    await refresh();
    if (reportMd?.trim()) {
      setLastReportDocx({
        title: `${tpl.shortLabel}_${entryTitle}`,
        markdown: reportMd,
      });
    } else {
      setLastReportDocx(null);
    }
    setImportPhase({
      kind: "done",
      fileName: opts.label,
      demo: opts.demoMode,
      chunked: opts.chunked,
      parts: opts.partCount,
      reportLabel: tpl.shortLabel,
    });
    announceStepDone(
      opts.demoMode
        ? "Étape terminée : résultat proposé (démo). Lisez-le en .docx."
        : `Étape terminée : résultat proposé (« ${tpl.shortLabel} »). Lisez le document final en .docx.`,
    );
    setActiveId(entry.id);
    setView("detail");
  }

  async function runTranscriptionJob(opts: {
    label: string;
    parts: File[];
    clientChunked: boolean;
    durationMs?: number;
    fileName?: string;
    jobId: string;
    initialTexts?: string[];
    startIndex?: number;
    splitHint?: boolean;
  }) {
    const {
      label,
      parts,
      clientChunked,
      durationMs,
      fileName,
      jobId,
      initialTexts = [],
      startIndex = 0,
      splitHint = false,
    } = opts;

    const texts = initialTexts.slice();
    let demoMode = false;
    let demoMessage: string | undefined;
    let serverChunked = false;
    let serverParts = parts.length;

    for (let i = startIndex; i < parts.length; i++) {
      const part = parts[i]!;
      setImportPhase({
        kind: "transcribe",
        fileName: label,
        part: parts.length > 1 ? i + 1 : undefined,
        parts: parts.length > 1 ? parts.length : undefined,
        chunking: splitHint && parts.length === 1,
        background: false,
      });

      const data = await postTranscribe(part);
      texts.push(data.text);
      if (data.demoMode) {
        demoMode = true;
        demoMessage = data.message;
      }
      if (data.chunked) serverChunked = true;
      if (data.parts && data.parts > serverParts) serverParts = data.parts;

      try {
        await updateImportJobProgress(jobId, {
          texts: texts.slice(),
          nextIndex: i + 1,
          demoMode,
          demoMessage,
        });
      } catch {
        // Progress persist is best-effort.
      }
    }

    const fullText = texts.filter(Boolean).join("\n\n").trim();
    if (!fullText) {
      throw new Error("Aucun texte renvoyé par la transcription.");
    }

    const chunked = clientChunked || serverChunked || parts.length > 1;
    const partCount = Math.max(parts.length, serverParts);

    await finishEntry({
      label,
      fullText,
      demoMode,
      demoMessage,
      chunked,
      partCount,
      durationMs,
      fileName,
      audioMimeType: parts[0]?.type,
      jobId,
    });
  }

  async function handleAudio(
    blob: Blob,
    meta: { source: "upload"; durationMs?: number; fileName?: string },
  ) {
    const label = meta.fileName?.trim() || "audio";
    // New pick wins over any stuck resume job.
    try {
      await clearAllImportJobs();
    } catch {
      // ignore
    }
    resumingRef.current = false;
    setBusy(true);
    busyRef.current = true;
    setStatusMsg(null);
    setLastReportDocx(null);
    setCompletedNotice(null);
    setImportPhase({ kind: "file_ok", fileName: label });
    announceStepDone("Étape terminée : fichier accepté.");

    await withScreenWakeLock(async () => {
      try {
        if (blob.size > UPLOAD_MAX_BYTES) {
          throw new Error(
            `Fichier trop volumineux (max ~${Math.round(UPLOAD_MAX_BYTES / (1024 * 1024))} Mo).`,
          );
        }

        const split = await shouldClientSplit(blob);
        setImportPhase({
          kind: "verify",
          fileName: label,
          note: split
            ? "Fichier > 25 Mo : découpage en morceaux d’environ 8 Mo…"
            : "Préparation (fichier entier, pas de découpage)…",
        });
        announceStepDone(
          split
            ? "Étape terminée : vérification OK — découpage en cours."
            : "Étape terminée : vérification OK — envoi du fichier.",
        );

        let parts: File[] = [];
        let clientChunked = false;
        if (split) {
          try {
            const prepared = await prepareClientWhisperParts(blob, meta.fileName);
            parts = prepared.parts;
            clientChunked = prepared.chunked;
          } catch (err) {
            throw new Error(
              err instanceof Error
                ? err.message
                : "Impossible de découper ce fichier avant envoi.",
            );
          }
        } else {
          parts = [await materializeAudioFile(blob, meta.fileName)];
        }

        for (const p of parts) {
          if (p.size > WHISPER_MAX_BYTES) {
            throw new Error(
              "Une partie dépasse la limite Whisper (25 Mo). Réessayez.",
            );
          }
        }
        if (clientChunked) {
          for (const p of parts) {
            if (p.size > CHUNK_PART_BYTES + 256 * 1024) {
              throw new Error(
                "Une partie reste trop lourde. Réessayez, ou exportez un WAV plus léger.",
              );
            }
          }
        }

        const jobId = newId();
        const job: PersistedImportJob = {
          id: jobId,
          fileName: label,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          texts: [],
          nextIndex: 0,
          totalParts: parts.length,
          durationMs: meta.durationMs,
          source: "upload",
        };
        try {
          await saveImportJob(job, parts);
        } catch {
          // Persistence optional if quota fails — in-memory still works.
        }

        async function forceSplitAndTranscribe(partBytes: number, note: string) {
          setImportPhase({ kind: "verify", fileName: label, note });
          const prepared = await prepareClientWhisperParts(blob, meta.fileName, {
            force: true,
            partBytes,
          });
          parts = prepared.parts;
          clientChunked = prepared.chunked || parts.length > 1;
          try {
            await clearImportJob(jobId);
          } catch {
            // ignore
          }
          const nextJobId = newId();
          try {
            await saveImportJob(
              {
                ...job,
                id: nextJobId,
                texts: [],
                nextIndex: 0,
                totalParts: parts.length,
                updatedAt: new Date().toISOString(),
              },
              parts,
            );
          } catch {
            // ignore
          }
          await runTranscriptionJob({
            label,
            parts,
            clientChunked,
            durationMs: meta.durationMs,
            fileName: meta.fileName,
            jobId: nextJobId,
            splitHint: true,
          });
        }

        try {
          await runTranscriptionJob({
            label,
            parts,
            clientChunked,
            durationMs: meta.durationMs,
            fileName: meta.fileName,
            jobId,
            splitHint: split,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "";
          const retriable =
            isTransientNetworkError(err) ||
            /Serveur indisponible \(50[24]\)|Nouvel essai avec découpage|trop lourd.*413|413|timeout|trop longue|Load failed/i.test(
              msg,
            );
          if (!retriable) throw err;

          if (blob.size <= WHISPER_MAX_BYTES) {
            setImportPhase({
              kind: "verify",
              fileName: label,
              note: "Nouvel essai sans découpage…",
            });
            parts = [await materializeAudioFile(blob, meta.fileName)];
            clientChunked = false;
            const retryId = newId();
            try {
              await clearImportJob(jobId);
              await saveImportJob(
                {
                  ...job,
                  id: retryId,
                  texts: [],
                  nextIndex: 0,
                  totalParts: 1,
                  updatedAt: new Date().toISOString(),
                },
                parts,
              );
            } catch {
              // ignore
            }
            await runTranscriptionJob({
              label,
              parts,
              clientChunked: false,
              durationMs: meta.durationMs,
              fileName: meta.fileName,
              jobId: retryId,
            });
          } else {
            try {
              await forceSplitAndTranscribe(
                CHUNK_PART_BYTES,
                "Nouvel essai : découpage ~8 Mo…",
              );
            } catch (err2) {
              const msg2 = err2 instanceof Error ? err2.message : "";
              if (
                !(
                  isTransientNetworkError(err2) ||
                  /Serveur indisponible \(50[24]\)|413|timeout|trop longue|trop lourd|Load failed/i.test(
                    msg2,
                  )
                )
              ) {
                throw err2;
              }
              try {
                await forceSplitAndTranscribe(
                  CHUNK_RETRY_BYTES,
                  "Dernier essai : découpage plus fin (~4 Mo)…",
                );
              } catch {
                throw new Error(
                  "Impossible de transcrire ce fichier malgré plusieurs essais. Réessayez en wav / mp3.",
                );
              }
            }
          }
        }
      } catch (err) {
        // Never surface a transient background abort as a hard failure if we
        // still have a persisted job — user can reopen and it will resume.
        if (isTransientNetworkError(err)) {
          setImportPhase({
            kind: "transcribe",
            fileName: label,
            background: true,
            note:
              "Import en attente (arrière-plan). Rouvrez Murmure — la reprise est automatique.",
          });
          setStatusMsg(
            "Transcription en pause — elle reprendra à la réouverture de l’app.",
          );
          // Keep busy=false so UI is usable; resume effect will pick up.
        } else {
          const raw = err instanceof Error ? err.message : "Erreur inattendue.";
          const reason = /did not match the expected pattern/i.test(raw)
            ? "Envoi du fichier impossible (Safari). Réessayez, ou convertissez en mp3 / m4a."
            : raw;
          setImportPhase({ kind: "error", fileName: label, reason });
          setStatusMsg(reason);
        }
      } finally {
        setBusy(false);
        busyRef.current = false;
      }
    });
  }

  async function cancelBusyImport() {
    try {
      await clearAllImportJobs();
    } catch {
      // ignore
    }
    setBusy(false);
    busyRef.current = false;
    resumingRef.current = false;
    setImportPhase({ kind: "idle" });
    setCompletedNotice(null);
    setStatusMsg("Import annulé — vous pouvez choisir un nouveau fichier audio.");
  }

  // Auto-resume interrupted jobs once on mount / when returning from background pause.
  // Do NOT re-lock the UI on every visibilitychange — that blocked « ajouter audio ».
  useEffect(() => {
    const resume = async (reason: "mount" | "unpause") => {
      if (busyRef.current || resumingRef.current) return;
      let loaded: Awaited<ReturnType<typeof loadActiveImportJob>> = null;
      try {
        loaded = await loadActiveImportJob();
      } catch {
        return;
      }
      if (!loaded) return;
      if (busyRef.current || resumingRef.current) return;

      // On visibility: only resume if we were explicitly paused mid-import.
      if (reason === "unpause") {
        const phase = importPhaseRef.current;
        const paused =
          phase.kind === "transcribe" && phase.background === true;
        if (!paused) return;
      }

      const { job, parts } = loaded;
      resumingRef.current = true;
      setBusy(true);
      busyRef.current = true;
      setView("home");
      setImportPhase({
        kind: "transcribe",
        fileName: job.fileName,
        part: job.totalParts > 1 ? job.nextIndex + 1 : undefined,
        parts: job.totalParts > 1 ? job.totalParts : undefined,
        note: "Reprise de la transcription interrompue…",
      });
      setStatusMsg("Reprise automatique — ou Annuler pour importer un autre fichier.");

      await withScreenWakeLock(async () => {
        try {
          await runTranscriptionJob({
            label: job.fileName,
            parts,
            clientChunked: job.totalParts > 1,
            durationMs: job.durationMs,
            fileName: job.fileName,
            jobId: job.id,
            initialTexts: job.texts,
            startIndex: job.nextIndex,
            splitHint: job.totalParts > 1,
          });
        } catch (err) {
          if (isTransientNetworkError(err)) {
            setImportPhase({
              kind: "transcribe",
              fileName: job.fileName,
              background: true,
              note:
                "Toujours en pause — rouvrez Murmure, ou Annuler pour un nouvel import.",
            });
            setStatusMsg(
              "Transcription en pause — Annuler pour choisir un autre audio.",
            );
          } else {
            try {
              await clearImportJob(job.id);
            } catch {
              // ignore
            }
            const reasonMsg =
              err instanceof Error ? err.message : "Erreur inattendue.";
            setImportPhase({
              kind: "error",
              fileName: job.fileName,
              reason: reasonMsg,
            });
            setStatusMsg(reasonMsg);
          }
        } finally {
          setBusy(false);
          busyRef.current = false;
          resumingRef.current = false;
        }
      });
    };

    if (!resumeStarted.current) {
      resumeStarted.current = true;
      void resume("mount");
    }

    const onVisible = () => {
      if (document.visibilityState === "visible") void resume("unpause");
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount + visibility only
  }, []);

  async function patchActive(
    patch: Pick<
      DiaryEntry,
      "title" | "transcript" | "summary" | "diarizationMd" | "reportKind" | "reportMd"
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
              Retranscription → texte brut → ChatGPT rédige selon le plan →
              Murmure propose le résultat. Aucun micro.
            </p>

            <ImportPanel
              busy={busy}
              reportKind={reportKind}
              onReportKindChange={(kind) => {
                setReportKind(kind);
                reportKindRef.current = kind;
              }}
              onAudio={handleAudio}
              onCancelBusy={() => {
                void cancelBusyImport();
              }}
            />

            <ImportFlowStatus
              phase={importPhase}
              completedNotice={completedNotice}
              onReadDocx={
                lastReportDocx
                  ? () => {
                      downloadMarkdownAsDocx(
                        lastReportDocx.title,
                        lastReportDocx.markdown,
                      );
                      setStatusMsg("Document Word (.docx) téléchargé — ouvrez-le pour le lire.");
                    }
                  : undefined
              }
            />

            <p className="mode-hint" role="status">
              {apiStatus == null
                ? "Vérification du mode transcription…"
                : apiStatus.whisperReady
                  ? "Whisper prêt — transcription réelle activée."
                  : "Mode démo — OPENAI_API_KEY manquante côté app."}
            </p>
            {busy ? <div className="busy-bar" aria-hidden /> : null}
            {apiStatus?.buildId ? (
              <p className="build-chip">build {apiStatus.buildId}</p>
            ) : null}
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
          <>
            {completedNotice || statusMsg ? (
              <p className="step-complete-toast" role="status" aria-live="assertive">
                {completedNotice || statusMsg}
              </p>
            ) : null}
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
          </>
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
            {statusMsg ? <p className="status-line">{statusMsg}</p> : null}
          </div>
        ) : null}
      </main>
    </div>
  );
}
