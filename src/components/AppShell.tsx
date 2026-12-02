"use client";

import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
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
  defaultTitle,
  deleteEntry,
  listEntries,
  saveEntry,
  searchEntries,
} from "../lib/storage";
import type { DiaryEntry, StatusResponse, SummarizeResponse, TranscribeResponse } from "../lib/types";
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
  const [apiStatus, setApiStatus] = useState<StatusResponse | null>(null);
  const [, startTransition] = useTransition();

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
    const form = new FormData();
    form.append("audio", file);
    const res = await fetch("/api/transcribe", { method: "POST", body: form });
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
      const gateway = res.status === 502 || res.status === 504 || res.status === 524;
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
      const reason = [data.error, data.detail].filter(Boolean).join(" — ");
      throw new Error(reason || `Transcription impossible (${res.status})`);
    }
    if (!data.text?.trim()) {
      throw new Error("Aucun texte renvoyé par la transcription.");
    }
    return data;
  }

  async function handleAudio(
    blob: Blob,
    meta: { source: "upload"; durationMs?: number; fileName?: string },
  ) {
    const label = meta.fileName?.trim() || "audio";
    setBusy(true);
    setStatusMsg(null);
    setImportPhase({ kind: "file_ok", fileName: label });

    // Keep screen awake so the phone doesn’t suspend the tab mid-import.
    await withScreenWakeLock(async () => {
      try {
        if (blob.size > UPLOAD_MAX_BYTES) {
          throw new Error(
            `Fichier trop volumineux (max ~${Math.round(UPLOAD_MAX_BYTES / (1024 * 1024))} Mo).`,
          );
        }

        // Split only when the original file itself is > 25 Mo (parts ~8 Mo).
        const split = await shouldClientSplit(blob);
        setImportPhase({
          kind: "verify",
          fileName: label,
          note: split
            ? "Fichier > 25 Mo : découpage en morceaux d’environ 8 Mo…"
            : "Préparation (fichier entier, pas de découpage)…",
        });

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

        async function transcribeParts(list: File[], chunkingHint: boolean) {
          const texts: string[] = [];
          let demoMode = false;
          let demoMessage: string | undefined;
          let serverChunked = false;
          let serverParts = list.length;

          for (let i = 0; i < list.length; i++) {
            const part = list[i]!;
            // If the screen locked mid-flight, wait until we’re visible again.
            if (
              typeof document !== "undefined" &&
              document.visibilityState === "hidden"
            ) {
              setImportPhase({
                kind: "transcribe",
                fileName: label,
                chunking: true,
              });
              await new Promise<void>((resolve) => {
                const onVis = () => {
                  if (document.visibilityState === "visible") {
                    document.removeEventListener("visibilitychange", onVis);
                    resolve();
                  }
                };
                document.addEventListener("visibilitychange", onVis);
              });
            }
            setImportPhase({
              kind: "transcribe",
              fileName: label,
              part: list.length > 1 ? i + 1 : undefined,
              parts: list.length > 1 ? list.length : undefined,
              chunking: chunkingHint && list.length === 1,
            });
            const data = await postTranscribe(part);
            texts.push(data.text);
            if (data.demoMode) {
              demoMode = true;
              demoMessage = data.message;
            }
            if (data.chunked) serverChunked = true;
            if (data.parts && data.parts > serverParts) serverParts = data.parts;
          }
          return { texts, demoMode, demoMessage, serverChunked, serverParts };
        }

        async function forceSplitAndTranscribe(partBytes: number, note: string) {
          setImportPhase({ kind: "verify", fileName: label, note });
          const prepared = await prepareClientWhisperParts(blob, meta.fileName, {
            force: true,
            partBytes,
          });
          parts = prepared.parts;
          clientChunked = prepared.chunked || parts.length > 1;
          return transcribeParts(parts, true);
        }

        let result: Awaited<ReturnType<typeof transcribeParts>>;
        try {
          result = await transcribeParts(parts, split);
        } catch (err) {
          const msg = err instanceof Error ? err.message : "";
          const retriable =
            /Serveur indisponible \(50[24]\)|Nouvel essai avec découpage|trop lourd.*413|413|timeout|trop longue/i.test(
              msg,
            );
          if (!retriable) throw err;

          // Small files: one simple retry — never explode into many Web Audio parts.
          if (blob.size <= WHISPER_MAX_BYTES) {
            setImportPhase({
              kind: "verify",
              fileName: label,
              note: "Nouvel essai sans découpage…",
            });
            parts = [await materializeAudioFile(blob, meta.fileName)];
            clientChunked = false;
            result = await transcribeParts(parts, false);
          } else {
            try {
              result = await forceSplitAndTranscribe(
                CHUNK_PART_BYTES,
                "Nouvel essai : découpage ~8 Mo…",
              );
            } catch (err2) {
              const msg2 = err2 instanceof Error ? err2.message : "";
              if (
                !/Serveur indisponible \(50[24]\)|413|timeout|trop longue|trop lourd/i.test(
                  msg2,
                )
              ) {
                throw err2;
              }
              try {
                result = await forceSplitAndTranscribe(
                  CHUNK_RETRY_BYTES,
                  "Dernier essai : découpage plus fin (~4 Mo)…",
                );
              } catch {
                throw new Error(
                  "Impossible de transcrire ce fichier malgré le découpage. Réessayez en wav / mp3.",
                );
              }
            }
          }
        }

        const { texts, demoMode, demoMessage, serverChunked, serverParts } =
          result;

        const fullText = texts.filter(Boolean).join("\n\n").trim();
        if (!fullText) {
          throw new Error("Aucun texte renvoyé par la transcription.");
        }

        const chunked = clientChunked || serverChunked || parts.length > 1;
        const partCount = Math.max(parts.length, serverParts);

        let summary: string | undefined;
        if (!demoMode && fullText.length >= 40) {
          setImportPhase({ kind: "summary", fileName: label });
          try {
            const sRes = await fetch("/api/summarize", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ transcript: fullText }),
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
        const titleFromFile = displayTitleFromFileName(meta.fileName);
        const entry: DiaryEntry = {
          id: newId(),
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
          title: titleFromFile || defaultTitle(now),
          transcript: fullText,
          summary,
          durationMs: meta.durationMs,
          source: "upload",
          demoMode,
          audioMimeType: parts[0]?.type || blob.type,
        };
        await saveEntry(entry);
        await refresh();
        setImportPhase({
          kind: "done",
          fileName: label,
          demo: demoMode,
          chunked,
          parts: partCount,
        });
        setActiveId(entry.id);
        setView("detail");
        setStatusMsg(
          demoMode
            ? demoMessage || "Note créée en mode démo."
            : chunked && partCount > 1
              ? `Note transcrite (${partCount} parties reconstituées).`
              : "Note transcrite.",
        );
      } catch (err) {
        const raw = err instanceof Error ? err.message : "Erreur inattendue.";
        const reason = /did not match the expected pattern/i.test(raw)
          ? "Envoi du fichier impossible (Safari). Réessayez, ou convertissez en mp3 / m4a."
          : raw;
        setImportPhase({ kind: "error", fileName: label, reason });
        setStatusMsg(reason);
      } finally {
        setBusy(false);
      }
    });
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
              Choisissez un fichier audio (Plaud, téléphone, etc.). Aucun micro —
              Murmure ne fait que retranscrire.
            </p>

            <ImportPanel busy={busy} onAudio={handleAudio} />

            <ImportFlowStatus phase={importPhase} />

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
