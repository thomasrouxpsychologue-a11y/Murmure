"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { ImportPanel } from "./ImportPanel";
import { ImportFlowStatus, type ImportPhase } from "./ImportFlowStatus";
import { JournalList } from "./JournalList";
import { EntryDetail } from "./EntryDetail";
import { DocPreview } from "./DocPreview";
import { ReportKindPicker } from "./ReportKindPicker";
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
};

function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `note-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export type MurmureSurface = "mobile" | "desktop";

type AppShellProps = {
  /** Phone vs desktop surface (same résumé pipeline). */
  surface?: MurmureSurface;
};

export function AppShell({ surface = "mobile" }: AppShellProps) {
  const isMobile = surface === "mobile";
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
  const [writeBusy, setWriteBusy] = useState(false);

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
          const parsed = parseInterlocuteursHandoff(JSON.parse(text));
          if (parsed) await ingestInterlocuteursHandoff(parsed);
          else {
            setStatusMsg(
              "Presse-papiers sans handoff Interlocuteurs — importez le JSON dans Compte.",
            );
          }
        } catch {
          setStatusMsg(
            "Impossible de lire le presse-papiers — importez le fichier JSON Interlocuteurs.",
          );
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

  /** Step 1 → 2 : text diarization ready → plan choice. */
  async function handleTextImport(ingested: IngestedText) {
    const gen = ++importGenRef.current;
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
          createdAt: new Date().toISOString(),
          transcript: ingested.transcript,
          diarizationMd: ingested.diarizationMd || "",
          diarization: ingested.diarization,
          source: "interlocuteurs",
        });
        setImportPhase({ kind: "done", fileName: ingested.sourceLabel });
        return;
      }

      const next: Draft = {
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
      };
      if (gen !== importGenRef.current) return;
      setDraft(next);
      setImportPhase({
        kind: "plan",
        fileName: ingested.sourceLabel,
        transcript: ingested.transcript,
      });
      announceStepDone("Étape terminée : texte prêt. Choisissez le plan.");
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
    const now = new Date();
    const entry: DiaryEntry = {
      id: newId(),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      title: draft.title,
      transcript: draft.transcript,
      diarizationMd: draft.diarizationMd,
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

  /** Step 3 → 4 : plan chosen, ChatGPT writes, show docx preview. */
  async function runPlanAndShowDocx() {
    if (!draft?.transcript.trim()) return;
    const tpl = getReportTemplate(reportKind);
    setWriteBusy(true);
    setImportPhase({
      kind: "docx",
      fileName: draft.fileName,
      planLabel: tpl.shortLabel,
      writing: true,
    });
    announceStepDone(`Étape terminée : plan « ${tpl.shortLabel} » choisi.`);

    let markdown = "";
    try {
      const rRes = await withBackgroundRetries(
        async () => {
          try {
            return await fetch("/api/report", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                transcript: draft.transcript,
                title: draft.title,
                createdAt: new Date().toISOString(),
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
          ? ensureReportSections(rData.markdown, reportKind)
          : "";
      }
    } catch (err) {
      if (err instanceof Error && /413|trop volumineux/i.test(err.message)) {
        setStatusMsg(err.message);
      }
      // fallback below
    }
    if (!markdown) {
      markdown = emptyReportMarkdown({
        kind: reportKind,
        title: draft.title,
        createdAt: new Date().toISOString(),
        transcriptHint: draft.transcript,
      });
    }

    setDraft({ ...draft, reportKind, reportMd: markdown });
    setImportPhase({
      kind: "docx",
      fileName: draft.fileName,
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
    const entry: DiaryEntry = {
      id: newId(),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      title: draft.title,
      transcript: draft.transcript,
      diarizationMd: draft.diarizationMd,
      diarization: draft.diarization,
      reportKind: draft.reportKind || reportKind,
      reportMd: draft.reportMd,
      source: "upload",
      demoMode: draft.demoMode,
    };
    await withIdbTimeout(() => saveEntry(entry), 4000, "saveEntry");
    await refresh();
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
          <div className={`home home-${surface}`}>
            <nav className="surface-nav" aria-label="Surface">
              <Link href="/" className="nav-home">
                Murmure
              </Link>
              <span className="nav-sep" aria-hidden>
                /
              </span>
              <span className="nav-current">
                {isMobile ? "Téléphone" : "Ordinateur"}
              </span>
              <Link
                href={isMobile ? "/desktop" : "/mobile"}
                className="nav-switch"
              >
                {isMobile ? "Version bureau" : "Version téléphone"}
              </Link>
              <a
                href={interlocuteursAppUrl(isMobile ? "/mobile" : "/desktop")}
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
                href={interlocuteursAppUrl("/mobile")}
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

            {showFileStep ? (
              <ImportPanel
                busy={busy}
                onText={(ingested) => void handleTextImport(ingested)}
                onCancelBusy={cancelBusyImport}
              />
            ) : null}

            {importPhase.kind === "plan" && draft ? (
              <section className="pipeline-panel" aria-label="3. Choix du plan">
                <p className="pipeline-step-label">2 — Texte (intégral)</p>
                <label className="field">
                  <span className="sr-only">Texte complet</span>
                  <textarea
                    className="raw-full-editor"
                    rows={14}
                    value={draft.transcript}
                    onChange={(e) =>
                      setDraft({ ...draft, transcript: e.target.value })
                    }
                  />
                </label>
                <p className="lede" style={{ marginTop: 0 }}>
                  Totalité du texte conservée
                  {draft.transcript.length
                    ? ` (${draft.transcript.length.toLocaleString("fr-FR")} caractères)`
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
                  Enregistrer le texte brut dans le journal
                </button>
                <p className="pipeline-step-label">3 — Choix du plan</p>
                <ReportKindPicker
                  value={reportKind}
                  onChange={setReportKind}
                  disabled={writeBusy}
                  legend="Modèle de compte rendu"
                />
                <button
                  type="button"
                  className="solid-btn"
                  disabled={writeBusy}
                  onClick={() => void runPlanAndShowDocx()}
                >
                  {writeBusy ? "Rédaction…" : `Rédiger « ${tpl.shortLabel} » → document`}
                </button>
              </section>
            ) : null}

            {importPhase.kind === "docx" && draft ? (
              <section className="pipeline-panel" aria-label="4. Affichage docx">
                <p className="pipeline-step-label">4 — Affichage du document</p>
                {importPhase.writing || !draft.reportMd ? (
                  <p className="lede">Rédaction ChatGPT en cours…</p>
                ) : (
                  <>
                    <DocPreview markdown={draft.reportMd} />
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() =>
                        downloadMarkdownAsDocx(
                          `${getReportTemplate(draft.reportKind || reportKind).shortLabel}_${draft.title}`,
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
