"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { ImportPanel } from "./ImportPanel";
import { ImportFlowStatus, type ImportPhase } from "./ImportFlowStatus";
import { JournalList } from "./JournalList";
import { EntryDetail } from "./EntryDetail";
import { DocPreview } from "./DocPreview";
import { ReportKindPicker } from "./ReportKindPicker";
import {
  displayTitleFromFileName,
  isAppleWebKit,
  materializeAudioFile,
} from "../lib/audio-file";
import {
  isLikelyCompressedAudio,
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
  loadImportJobParts,
  peekActiveImportJob,
  saveImportJob,
  updateImportJobProgress,
  type PersistedImportJob,
} from "../lib/import-job";
import { withIdbTimeout } from "../lib/idb-timeout";
import {
  defaultTitle,
  deleteEntry,
  getEntry,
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
  DiarizationResult,
  ReportResponse,
  StatusResponse,
  TranscribeResponse,
} from "../lib/types";
import { withScreenWakeLock } from "../lib/wake-lock";
import { readJsonResponse } from "../lib/http-json";
import {
  HANDOFF_READY_TYPE,
  HANDOFF_TYPE,
  interlocuteursAppUrl,
  isInterlocuteursOrigin,
  parseInterlocuteursHandoff,
  type InterlocuteursHandoffV1,
} from "../lib/sister-apps";

type View = "home" | "journal" | "detail" | "compte";

type Draft = {
  fileName: string;
  transcript: string;
  title: string;
  demoMode: boolean;
  demoMessage?: string;
  audioMimeType?: string;
  durationMs?: number;
  jobId?: string;
  reportKind?: ReportKind;
  reportMd?: string;
  /** Voice (or text) diarization Markdown by interlocutor. */
  diarizationMd?: string;
  /** Structured diarization for timeline / rename / JSON·SRT. */
  diarization?: DiarizationResult;
};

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
  const [apiStatus, setApiStatus] = useState<StatusResponse | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [reportKind, setReportKind] = useState<ReportKind>(DEFAULT_REPORT_KIND);
  const [writeBusy, setWriteBusy] = useState(false);

  const [, startTransition] = useTransition();
  const resumeStarted = useRef(false);
  const busyRef = useRef(false);
  const resumingRef = useRef(false);
  /** Bumped on cancel / new import — ignore stale async work. */
  const importGenRef = useRef(0);
  /** In-memory parts for mid-session pause — never reload IDB buffers on Safari. */
  const livePartsRef = useRef<File[] | null>(null);
  const liveJobRef = useRef<PersistedImportJob | null>(null);
  /** Saved entry awaiting late voice diarization persistence. */
  const pendingVoiceEntryRef = useRef<{ gen: number; entryId: string } | null>(null);
  const importPhaseRef = useRef<ImportPhase>({ kind: "idle" });
  importPhaseRef.current = importPhase;
  const [pendingResume, setPendingResume] = useState<PersistedImportJob | null>(
    null,
  );

  function isImportStale(gen: number): boolean {
    return gen !== importGenRef.current;
  }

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
      const now = new Date().toISOString();
      const entry: DiaryEntry = {
        id: newId(),
        createdAt: handoff.createdAt || now,
        updatedAt: now,
        title: handoff.title.trim() || "Diarisation Interlocuteurs",
        transcript: handoff.transcript.trim(),
        diarizationMd: handoff.diarizationMd.trim() || undefined,
        diarization:
          handoff.diarization &&
          typeof handoff.diarization === "object" &&
          Array.isArray(
            (handoff.diarization as DiarizationResult).segments,
          )
            ? (handoff.diarization as DiarizationResult)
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
      // Drop query so a refresh doesn't re-prompt clipboard.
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
      if (!parsed) return;
      void ingestInterlocuteursHandoff(parsed);
    };
    window.addEventListener("message", onMessage);

    if (fromInterlocuteurs && window.opener) {
      try {
        const target = interlocuteursAppUrl();
        window.opener.postMessage(
          { type: HANDOFF_READY_TYPE },
          new URL(target).origin,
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
          if (!cancelled) {
            setStatusMsg(
              "Impossible de lire le presse-papiers — importez le fichier JSON dans Compte.",
            );
            setView("compte");
          }
        }
      })();
    } else if (fromInterlocuteurs && via === "file") {
      setView("compte");
      setStatusMsg(
        "Importez le fichier « …-murmure.json » téléchargé depuis Interlocuteurs.",
      );
    }

    return () => {
      cancelled = true;
      window.removeEventListener("message", onMessage);
    };
  }, [ingestInterlocuteursHandoff]);

  const filtered = useMemo(() => searchEntries(entries, query), [entries, query]);
  const active = entries.find((e) => e.id === activeId) ?? null;

  async function postTranscribe(
    file: File,
    opts?: { forceSplit?: boolean; segmentSeconds?: number; gen?: number },
  ): Promise<TranscribeResponse> {
    // Prefer already-normalized File (avoid triple ArrayBuffer copy on Safari).
    const upload =
      file instanceof File && /^audio\./i.test(file.name)
        ? file
        : await materializeAudioFile(file, file.name);
    const name = upload.name || "audio.bin";

    return withBackgroundRetries(
      async () => {
        if (opts?.gen != null && isImportStale(opts.gen)) {
          throw new Error("Import annulé.");
        }
        const form = new FormData();
        form.append("audio", upload);
        if (opts?.forceSplit) form.append("forceSplit", "1");
        if (opts?.segmentSeconds != null) {
          form.append("segmentSeconds", String(opts.segmentSeconds));
        }
        let res: Response;
        try {
          res = await fetch("/api/transcribe", {
            method: "POST",
            body: form,
            cache: "no-store",
          });
        } catch (err) {
          throw err instanceof Error ? err : new TypeError("Failed to fetch");
        }
        const rawBody = await res.text();
        let data: TranscribeResponse & { error?: string; detail?: string };
        try {
          data = JSON.parse(rawBody) as TranscribeResponse & {
            error?: string;
            detail?: string;
          };
        } catch {
          if (res.status === 401 || res.status === 403) {
            throw new Error(
              "Session Cursor expirée — rouvrez l’app depuis Cursor puis réessayez.",
            );
          }
          if (res.status === 413) {
            throw new Error(
              "Fichier trop lourd pour un seul envoi (413). Nouvel essai avec découpage…",
            );
          }
          const gateway =
            res.status === 502 ||
            res.status === 503 ||
            res.status === 504 ||
            res.status === 524;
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
          if (res.status === 401 || res.status === 403) {
            throw new Error(
              data.error === "unauthorized" || data.error === "forbidden"
                ? "Session Cursor expirée — rouvrez l’app depuis Cursor puis réessayez."
                : data.error ||
                    "Session Cursor expirée — rouvrez l’app depuis Cursor puis réessayez.",
            );
          }
          if (res.status === 413) {
            throw new Error(
              data.error ||
                "Fichier trop lourd pour un seul envoi (413). Nouvel essai avec découpage…",
            );
          }
          if (
            res.status === 502 ||
            res.status === 503 ||
            res.status === 504 ||
            res.status === 524
          ) {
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
          if (opts?.gen != null && isImportStale(opts.gen)) return;
          setImportPhase((prev) => {
            if (prev.kind !== "raw") {
              return {
                kind: "raw",
                fileName: name,
                progress: true,
                background: hidden,
                note: hidden
                  ? "Connexion interrompue — reprise automatique…"
                  : "Nouvel essai silencieux…",
              };
            }
            return {
              ...prev,
              progress: true,
              background: hidden,
              note: hidden
                ? "Connexion interrompue — reprise automatique…"
                : "Nouvel essai silencieux…",
            };
          });
        },
      },
    );
  }

  /** Step 2 complete → stop. Step 3 is plan choice (user). */
  async function onRawReady(opts: {
    label: string;
    fullText: string;
    demoMode?: boolean;
    demoMessage?: string;
    durationMs?: number;
    fileName?: string;
    audioMimeType?: string;
    jobId?: string;
    gen?: number;
    /** Keep in-memory audio briefly for voice diarization. */
    keepPartsForDiarize?: File[];
  }) {
    if (opts.gen != null && isImportStale(opts.gen)) return;
    const titleFromFile = displayTitleFromFileName(opts.fileName);
    const entryTitle = titleFromFile || defaultTitle(new Date());
    const next: Draft = {
      fileName: opts.label,
      transcript: opts.fullText,
      title: entryTitle,
      demoMode: Boolean(opts.demoMode),
      demoMessage: opts.demoMessage,
      audioMimeType: opts.audioMimeType,
      durationMs: opts.durationMs,
      jobId: opts.jobId,
    };
    setDraft(next);
    liveJobRef.current = null;
    setPendingResume(null);
    setImportPhase({
      kind: "plan",
      fileName: opts.label,
      transcript: opts.fullText,
    });
    announceStepDone("Étape terminée : texte brut prêt. Choisissez le plan.");
    setBusy(false);
    busyRef.current = false;

    const partsForVoice = opts.keepPartsForDiarize?.length
      ? opts.keepPartsForDiarize
      : livePartsRef.current;
    livePartsRef.current = null;
    if (partsForVoice?.length && opts.gen != null) {
      void runVoiceDiarization(partsForVoice, entryTitle, opts.gen);
    }
  }

  /** Voice diarization while audio parts still available (gpt-4o-transcribe-diarize). */
  async function runVoiceDiarization(
    parts: File[],
    title: string,
    gen: number,
  ) {
    try {
      const form = new FormData();
      form.append("title", title);
      form.append("createdAt", new Date().toISOString());
      form.append("engine", "precision");
      for (const p of parts) {
        form.append("audio", p, p.name || "audio.wav");
      }
      const res = await fetch("/api/diarize-audio", {
        method: "POST",
        body: form,
        cache: "no-store",
      });
      if (isImportStale(gen)) return;
      const data = await readJsonResponse<{
        markdown?: string;
        result?: DiarizationResult;
        error?: string;
      }>(res, "Diarisation vocale impossible");
      if (!res.ok || !data.markdown?.trim()) return;
      const markdown = data.markdown.trim();
      const structured = data.result ?? undefined;
      setDraft((prev) =>
        prev && !isImportStale(gen)
          ? { ...prev, diarizationMd: markdown, diarization: structured }
          : prev,
      );
      const pendingVoice = pendingVoiceEntryRef.current;
      if (pendingVoice?.gen === gen) {
        const entry = await withIdbTimeout(
          () => getEntry(pendingVoice.entryId),
          4000,
          "getVoiceEntry",
        );
        if (entry) {
          await withIdbTimeout(
            () =>
              saveEntry({
                ...entry,
                diarizationMd: markdown,
                diarization: structured,
                updatedAt: new Date().toISOString(),
              }),
            4000,
            "saveVoiceEntry",
          );
          await refresh();
        }
        pendingVoiceEntryRef.current = null;
      }
      setStatusMsg("Diarisation vocale prête (par interlocuteur).");
    } catch {
      // Non-blocking — raw text + CR stay usable.
    }
  }

  /** Save full raw transcript to journal without requiring a CR yet. */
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
      durationMs: draft.durationMs,
      source: "upload",
      demoMode: draft.demoMode,
      audioMimeType: draft.audioMimeType,
    };
    await withIdbTimeout(() => saveEntry(entry), 4000, "saveRawEntry");
    if (!draft.diarizationMd) {
      pendingVoiceEntryRef.current = { gen: importGenRef.current, entryId: entry.id };
    }
    if (draft.jobId) {
      try {
        await clearImportJob(draft.jobId);
      } catch {
        // ignore
      }
    }
    await refresh();
    announceStepDone("Texte brut enregistré dans le journal (totalité).");
    setActiveId(entry.id);
    setView("detail");
    setDraft(null);
    setImportPhase({ kind: "done", fileName: entry.title });
  }

  async function runTranscriptionJob(opts: {
    label: string;
    parts: File[];
    clientChunked: boolean;
    durationMs?: number;
    fileName?: string;
    jobId: string;
    initialTexts?: string[];
    /** Index into `parts` to start from (usually 0). */
    startIndex?: number;
    /** Absolute part offset already done (for resume + progress UI). */
    progressOffset?: number;
    /** Absolute total parts for UI (defaults to parts.length). */
    progressTotal?: number;
    splitHint?: boolean;
    gen?: number;
  }) {
    const {
      label,
      parts,
      durationMs,
      fileName,
      jobId,
      initialTexts = [],
      startIndex = 0,
      progressOffset = 0,
      progressTotal = parts.length,
      splitHint = false,
      gen,
    } = opts;

    const texts = initialTexts.slice();
    let demoMode = false;
    let demoMessage: string | undefined;
    // Remaining parts only — mid-session unpause reuses this without IDB.
    livePartsRef.current = parts.slice(startIndex);

    for (let i = startIndex; i < parts.length; i++) {
      if (gen != null && isImportStale(gen)) {
        throw new Error("Import annulé.");
      }
      if (!busyRef.current && !resumingRef.current) {
        throw new Error("Import annulé.");
      }
      const part = parts[i]!;
      const absIndex = progressOffset + i;
      setImportPhase({
        kind: "raw",
        fileName: label,
        progress: true,
        part: progressTotal > 1 ? absIndex + 1 : undefined,
        parts: progressTotal > 1 ? progressTotal : undefined,
        note:
          splitHint && parts.length === 1
            ? "Découpage puis retranscription…"
            : undefined,
      });

      const data = await postTranscribe(part, { gen });
      texts.push(data.text);
      if (data.demoMode) {
        demoMode = true;
        demoMessage = data.message;
      }
      try {
        await withIdbTimeout(
          () =>
            updateImportJobProgress(jobId, {
              texts: texts.slice(),
              nextIndex: absIndex + 1,
              demoMode,
              demoMessage,
            }),
          2500,
          "updateImportJob",
        );
      } catch {
        // best-effort
      }
      // Drop finished part from the in-memory remaining list (Safari RAM).
      livePartsRef.current = parts.slice(i + 1);
      if (liveJobRef.current?.id === jobId) {
        liveJobRef.current = {
          ...liveJobRef.current,
          texts: texts.slice(),
          nextIndex: absIndex + 1,
          demoMode,
          demoMessage,
        };
      }
    }

    const fullText = texts.filter(Boolean).join("\n\n").trim();
    if (!fullText) {
      throw new Error("Aucun texte renvoyé par la transcription.");
    }

    await onRawReady({
      label,
      fullText,
      demoMode,
      demoMessage,
      durationMs,
      fileName,
      audioMimeType: parts[0]?.type,
      jobId,
      gen,
      keepPartsForDiarize: parts,
    });
  }

  async function handleAudio(
    blob: Blob,
    meta: { source: "upload"; durationMs?: number; fileName?: string },
  ) {
    const label = meta.fileName?.trim() || "audio";
    const gen = ++importGenRef.current;
    // Set busy/phase synchronously so the UI doesn't "flash" idle → gone.
    resumingRef.current = false;
    livePartsRef.current = null;
    liveJobRef.current = null;
    setPendingResume(null);
    setDraft(null);
    setBusy(true);
    busyRef.current = true;
    setStatusMsg(null);
    setCompletedNotice(null);
    setImportPhase({ kind: "file", fileName: label });
    announceStepDone("Étape terminée : fichier choisi.");

    // Never let a wedged IndexedDB (post-Safari-OOM) block a new import.
    try {
      await withIdbTimeout(() => clearAllImportJobs(), 2500, "clearImportJobs");
    } catch {
      // ignore — transcription can proceed without resume persistence
    }
    if (isImportStale(gen)) return;

    await withScreenWakeLock(async () => {
      try {
        if (isImportStale(gen)) return;
        if (!blob.size) {
          throw new Error(
            "Fichier audio vide après sélection (Safari). Réessayez.",
          );
        }
        if (blob.size > UPLOAD_MAX_BYTES) {
          throw new Error(
            `Fichier trop volumineux (max ~${Math.round(UPLOAD_MAX_BYTES / (1024 * 1024))} Mo).`,
          );
        }

        const split = await shouldClientSplit(blob);
        const compressed = isLikelyCompressedAudio(label, blob.type || "");
        // Safari: never Web Audio on compressed audio (OOM). ≤25 Mo → serveur
        // ffmpeg ; >25 Mo → refus guidé (pas de decode local).
        if (isAppleWebKit() && compressed && blob.size > WHISPER_MAX_BYTES) {
          throw new Error(
            `Sur Safari, les fichiers compressés de plus de ${Math.round(WHISPER_MAX_BYTES / (1024 * 1024))} Mo provoquent un plantage mémoire. Exportez en WAV découpé, ou un MP3 ≤ ${Math.round(WHISPER_MAX_BYTES / (1024 * 1024))} Mo.`,
          );
        }
        const safariServerSplit =
          isAppleWebKit() &&
          compressed &&
          split &&
          blob.size <= WHISPER_MAX_BYTES;

        setImportPhase({
          kind: "raw",
          fileName: label,
          progress: true,
          note: safariServerSplit
            ? "Envoi au serveur pour découpage…"
            : split
              ? "Préparation / découpage puis retranscription…"
              : "Retranscription brute…",
        });

        let parts: File[] = [];
        let clientChunked = false;
        if (safariServerSplit) {
          parts = [await materializeAudioFile(blob, meta.fileName)];
          clientChunked = false;
        } else if (split) {
          try {
            const prepared = await prepareClientWhisperParts(
              blob,
              meta.fileName,
            );
            parts = prepared.parts;
            clientChunked = prepared.chunked;
            // Avoid a second full Web Audio decode when the first already ran.
            if (
              (!clientChunked || parts.length < 2) &&
              prepared.method === "none"
            ) {
              const forced = await prepareClientWhisperParts(
                blob,
                meta.fileName,
                { force: true, partBytes: CHUNK_PART_BYTES },
              );
              if (forced.chunked && forced.parts.length > 1) {
                parts = forced.parts;
                clientChunked = true;
              }
            }
          } catch (splitErr) {
            if (blob.size <= WHISPER_MAX_BYTES) {
              setImportPhase({
                kind: "raw",
                fileName: label,
                progress: true,
                note: "Découpage local impossible — envoi au serveur…",
              });
              parts = [await materializeAudioFile(blob, meta.fileName)];
              clientChunked = false;
            } else {
              throw splitErr instanceof Error
                ? splitErr
                : new Error("Découpage MP3 impossible.");
            }
          }
        } else {
          parts = [await materializeAudioFile(blob, meta.fileName)];
        }
        if (isImportStale(gen)) return;

        for (const p of parts) {
          if (p.size > WHISPER_MAX_BYTES) {
            throw new Error(
              "Une partie dépasse la limite Whisper (25 Mo). Réessayez.",
            );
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
          await withIdbTimeout(
            () => saveImportJob(job, parts),
            8000,
            "saveImportJob",
          );
        } catch {
          // optional — don't stall Whisper on IDB
        }
        if (isImportStale(gen)) return;
        liveJobRef.current = job;

        /**
         * Safari: never decode MP3 in Web Audio after a failed single POST —
         * that is the recurrent OOM. Re-POST with forceSplit + shorter ffmpeg.
         */
        async function safariServerForceSplit(segmentSeconds: number) {
          if (isImportStale(gen)) return;
          setImportPhase({
            kind: "raw",
            fileName: label,
            progress: true,
            note: `Découpage serveur (~${segmentSeconds}s)…`,
          });
          announceStepDone(
            "Échec envoi — découpage serveur (sans Web Audio Safari)…",
          );
          const single = await materializeAudioFile(blob, meta.fileName);
          const data = await postTranscribe(single, {
            forceSplit: true,
            segmentSeconds,
            gen,
          });
          if (isImportStale(gen)) return;
          await onRawReady({
            label,
            fullText: data.text,
            demoMode: data.demoMode,
            demoMessage: data.message,
            durationMs: meta.durationMs,
            fileName: meta.fileName,
            audioMimeType: single.type,
            jobId,
            gen,
            keepPartsForDiarize: [single],
          });
        }

        async function forceSplitAndTranscribe(partBytes: number, note: string) {
          if (isImportStale(gen)) return;
          // Safari + compressed: server ffmpeg only (no client Web Audio).
          if (isAppleWebKit() && compressed) {
            if (blob.size > WHISPER_MAX_BYTES) {
              throw new Error(
                `Sur Safari, fichier compressé trop lourd (>${Math.round(WHISPER_MAX_BYTES / (1024 * 1024))} Mo). Exportez en WAV.`,
              );
            }
            const seg =
              partBytes <= CHUNK_RETRY_BYTES ? 45 : 60;
            await safariServerForceSplit(seg);
            return;
          }
          setImportPhase({
            kind: "raw",
            fileName: label,
            progress: true,
            note,
          });
          announceStepDone(
            "Échec envoi unique — démarrage du découpage automatique…",
          );
          const prepared = await prepareClientWhisperParts(blob, meta.fileName, {
            force: true,
            partBytes,
          });
          if (!prepared.chunked || prepared.parts.length < 2) {
            throw new Error(
              "Découpage impossible sur ce fichier. Réessayez en WAV, ou un export plus léger.",
            );
          }
          if (isImportStale(gen)) return;
          parts = prepared.parts;
          clientChunked = true;
          const nextJobId = newId();
          const nextJob: PersistedImportJob = {
            ...job,
            id: nextJobId,
            texts: [],
            nextIndex: 0,
            totalParts: parts.length,
            updatedAt: new Date().toISOString(),
          };
          try {
            await withIdbTimeout(() => clearImportJob(jobId), 2500, "clearJob");
            await withIdbTimeout(
              () => saveImportJob(nextJob, parts),
              8000,
              "saveSplitJob",
            );
          } catch {
            // ignore
          }
          if (isImportStale(gen)) return;
          liveJobRef.current = nextJob;
          livePartsRef.current = parts;
          setImportPhase({
            kind: "raw",
            fileName: label,
            progress: true,
            part: 1,
            parts: parts.length,
            note: `Découpage OK — ${parts.length} parties (~${Math.round(partBytes / (1024 * 1024))} Mo)…`,
          });
          await runTranscriptionJob({
            label,
            parts,
            clientChunked: true,
            durationMs: meta.durationMs,
            fileName: meta.fileName,
            jobId: nextJobId,
            splitHint: true,
            gen,
          });
        }

        try {
          if (safariServerSplit) {
            // One POST; server ffmpeg splits. Avoid client multi-part + Web Audio.
            const data = await postTranscribe(parts[0]!, {
              forceSplit: true,
              segmentSeconds: 90,
              gen,
            });
            if (isImportStale(gen)) return;
            await onRawReady({
              label,
              fullText: data.text,
              demoMode: data.demoMode,
              demoMessage: data.message,
              durationMs: meta.durationMs,
              fileName: meta.fileName,
              audioMimeType: parts[0]?.type,
              jobId,
              gen,
              keepPartsForDiarize: parts.slice(),
            });
          } else {
            await runTranscriptionJob({
              label,
              parts,
              clientChunked,
              durationMs: meta.durationMs,
              fileName: meta.fileName,
              jobId,
              splitHint: split,
              gen,
            });
          }
        } catch (err) {
          if (isImportStale(gen)) return;
          const msg = err instanceof Error ? err.message : "";
          if (/Import annulé/i.test(msg)) return;
          // 413 / trop lourd → always auto-split (even if original ≤ 25 Mo).
          const needsSplit =
            /413|trop lourd|découpage|Payload Too Large|too large/i.test(msg);
          const retriable =
            needsSplit ||
            isTransientNetworkError(err) ||
            /Serveur indisponible \(50[24]\)|timeout|trop longue|Load failed/i.test(
              msg,
            );
          if (!retriable) throw err;

          if (needsSplit) {
            try {
              await forceSplitAndTranscribe(
                CHUNK_PART_BYTES,
                "Fichier trop lourd — découpage automatique en ~2 Mo…",
              );
            } catch (err2) {
              if (isImportStale(gen)) return;
              if (
                !(
                  isTransientNetworkError(err2) ||
                  /413|timeout|trop|Load failed|50[24]|découpage/i.test(
                    err2 instanceof Error ? err2.message : "",
                  )
                )
              ) {
                throw err2;
              }
              await forceSplitAndTranscribe(
                CHUNK_RETRY_BYTES,
                "Nouvel essai — découpage plus fin (~1 Mo)…",
              );
            }
          } else if (blob.size <= WHISPER_MAX_BYTES) {
            if (isAppleWebKit() && compressed) {
              await safariServerForceSplit(60);
              return;
            }
            // Transient network on a small file: one simple retry, no split.
            parts = [await materializeAudioFile(blob, meta.fileName)];
            const retryId = newId();
            try {
              await withIdbTimeout(() => clearImportJob(jobId), 2500, "clearRetry");
              await withIdbTimeout(
                () =>
                  saveImportJob(
                    {
                      ...job,
                      id: retryId,
                      texts: [],
                      nextIndex: 0,
                      totalParts: 1,
                      updatedAt: new Date().toISOString(),
                    },
                    parts,
                  ),
                8000,
                "saveRetry",
              );
            } catch {
              // ignore
            }
            if (isImportStale(gen)) return;
            await runTranscriptionJob({
              label,
              parts,
              clientChunked: false,
              durationMs: meta.durationMs,
              fileName: meta.fileName,
              jobId: retryId,
              gen,
            });
          } else {
            try {
              await forceSplitAndTranscribe(
                CHUNK_PART_BYTES,
                "Nouvel essai — découpage ~2 Mo…",
              );
            } catch (err2) {
              if (isImportStale(gen)) return;
              if (
                !(
                  isTransientNetworkError(err2) ||
                  /413|timeout|trop|Load failed|50[24]/i.test(
                    err2 instanceof Error ? err2.message : "",
                  )
                )
              ) {
                throw err2;
              }
              await forceSplitAndTranscribe(
                CHUNK_RETRY_BYTES,
                "Dernier essai — découpage ~1 Mo…",
              );
            }
          }
        }
      } catch (err) {
        if (isImportStale(gen)) return;
        const msg = err instanceof Error ? err.message : "";
        if (/Import annulé/i.test(msg)) return;
        if (isTransientNetworkError(err)) {
          // Safari cold pause without in-memory parts → no auto-resume possible.
          if (isAppleWebKit() && !livePartsRef.current?.length) {
            setImportPhase({
              kind: "error",
              fileName: label,
              reason:
                "Connexion interrompue. Sur Safari, recommencez l’import (Annuler / nouvel fichier).",
            });
            setStatusMsg("Connexion interrompue — recommencez.");
          } else {
            setImportPhase({
              kind: "raw",
              fileName: label,
              progress: true,
              background: true,
              note: "Pause — reprise à la réouverture, ou Annuler.",
            });
            setStatusMsg("Retranscription en pause.");
          }
        } else {
          const raw = msg || "Erreur inattendue.";
          setImportPhase({ kind: "error", fileName: label, reason: raw });
          setStatusMsg(raw);
        }
      } finally {
        if (isImportStale(gen)) return;
        // onRawReady already clears busy on success
        if (importPhaseRef.current.kind !== "plan") {
          setBusy(false);
          busyRef.current = false;
        }
      }
    });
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
      if (rRes.ok) {
        const rData = (await rRes.json()) as ReportResponse;
        markdown = rData.markdown?.trim()
          ? ensureReportSections(rData.markdown, reportKind)
          : "";
      }
    } catch {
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
      durationMs: draft.durationMs,
      source: "upload",
      demoMode: draft.demoMode,
      audioMimeType: draft.audioMimeType,
    };
    await withIdbTimeout(() => saveEntry(entry), 4000, "saveEntry");
    if (!draft.diarizationMd) {
      pendingVoiceEntryRef.current = { gen: importGenRef.current, entryId: entry.id };
    }
    if (draft.jobId) {
      try {
        await clearImportJob(draft.jobId);
      } catch {
        // ignore
      }
    }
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

  async function cancelBusyImport() {
    // Invalidate any in-flight handleAudio / postTranscribe loops.
    importGenRef.current += 1;
    try {
      await withIdbTimeout(() => clearAllImportJobs(), 2000, "cancelClearJobs");
    } catch {
      // ignore
    }
    setBusy(false);
    busyRef.current = false;
    resumingRef.current = false;
    livePartsRef.current = null;
    liveJobRef.current = null;
    pendingVoiceEntryRef.current = null;
    setPendingResume(null);
    setWriteBusy(false);
    setDraft(null);
    setImportPhase({ kind: "idle" });
    setCompletedNotice(null);
    setStatusMsg("Annulé — recommencez à l’étape 1 (choix du fichier).");
  }

  async function startResumeFromJob(
    job: PersistedImportJob,
    partsOverride?: File[],
  ) {
    if (busyRef.current || resumingRef.current) return;
    const gen = ++importGenRef.current;
    resumingRef.current = true;
    setPendingResume(null);
    setBusy(true);
    busyRef.current = true;
    setView("home");
    setImportPhase({
      kind: "raw",
      fileName: job.fileName,
      progress: true,
      part: job.totalParts > 1 ? job.nextIndex + 1 : undefined,
      parts: job.totalParts > 1 ? job.totalParts : undefined,
      note: "Reprise de la retranscription…",
    });

    await withScreenWakeLock(async () => {
      try {
        let parts = partsOverride ?? null;
        if (!parts) {
          // Only remaining parts — never getAll() on Safari.
          parts = await withIdbTimeout(
            () =>
              loadImportJobParts(job.id, job.totalParts, job.nextIndex),
            15000,
            "loadImportParts",
          );
        }
        if (isImportStale(gen)) return;
        liveJobRef.current = job;
        await runTranscriptionJob({
          label: job.fileName,
          parts,
          clientChunked: job.totalParts > 1,
          durationMs: job.durationMs,
          fileName: job.fileName,
          jobId: job.id,
          initialTexts: job.texts,
          startIndex: 0,
          progressOffset: job.nextIndex,
          progressTotal: job.totalParts,
          splitHint: job.totalParts > 1,
          gen,
        });
      } catch (err) {
        if (isImportStale(gen)) return;
        const msg = err instanceof Error ? err.message : "";
        if (/Import annulé/i.test(msg)) return;
        if (isTransientNetworkError(err)) {
          setImportPhase({
            kind: "raw",
            fileName: job.fileName,
            progress: true,
            background: true,
            note: "Toujours en pause — ou Annuler.",
          });
        } else {
          livePartsRef.current = null;
          liveJobRef.current = null;
          try {
            await withIdbTimeout(
              () => clearImportJob(job.id),
              2500,
              "clearResumeJob",
            );
          } catch {
            // ignore
          }
          setImportPhase({
            kind: "error",
            fileName: job.fileName,
            reason: msg || "Erreur inattendue.",
          });
        }
      } finally {
        if (isImportStale(gen)) {
          resumingRef.current = false;
          return;
        }
        if (importPhaseRef.current.kind !== "plan") {
          setBusy(false);
          busyRef.current = false;
        }
        resumingRef.current = false;
      }
    });
  }

  useEffect(() => {
    // Cold start — Safari: leftover importParts WAV buffers OOM WebKit on open
    // ("Un problème récurrent est survenu"). Purge audio caches WITHOUT reading
    // values, then load the journal. Never getAll() part buffers; never race
    // listEntries with a PART_STORE scan.
    const boot = async () => {
      try {
        if (isAppleWebKit()) {
          await withIdbTimeout(
            () => clearAllImportJobs(),
            2000,
            "purgeImportSafari",
          );
          setPendingResume(null);
        } else {
          const job = await withIdbTimeout(
            () => peekActiveImportJob(),
            2500,
            "peekImportJob",
          );
          if (job && !busyRef.current) setPendingResume(job);
        }
      } catch {
        setPendingResume(null);
        try {
          await withIdbTimeout(
            () => clearAllImportJobs(),
            1500,
            "purgeImportFallback",
          );
        } catch {
          // IndexedDB wedged — UI must still paint.
        }
      }
      try {
        await refresh();
      } catch {
        // Journal load failed / timed out — keep empty list usable.
      }
    };
    if (!resumeStarted.current) {
      resumeStarted.current = true;
      void boot();
    }

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (busyRef.current || resumingRef.current) return;
      const phase = importPhaseRef.current;
      const paused = phase.kind === "raw" && phase.background === true;
      if (!paused) return;
      const liveJob = liveJobRef.current;
      const liveParts = livePartsRef.current;
      // Mid-session: reuse remaining in-memory parts (no IDB reload — Safari OOM).
      if (liveJob && liveParts?.length) {
        void startResumeFromJob({ ...liveJob }, liveParts);
        return;
      }
      // Cold / lost memory: Safari cannot cold-resume audio from IDB.
      if (isAppleWebKit()) {
        setPendingResume(null);
        return;
      }
      void peekActiveImportJob()
        .then((job) => {
          if (job) setPendingResume(job);
        })
        .catch(() => undefined);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
      // Accept either a single handoff or a backup wrapping one entry-like object.
      const handoff =
        parseInterlocuteursHandoff(json) ||
        (json &&
        typeof json === "object" &&
        (json as { type?: string }).type === HANDOFF_TYPE
          ? parseInterlocuteursHandoff(json)
          : null);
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

  // Keep the picker mounted during kind "file" (busy) so Safari doesn't
  // flash-unmount the control before raw progress appears.
  const showFileStep =
    importPhase.kind === "idle" ||
    importPhase.kind === "file" ||
    importPhase.kind === "error" ||
    importPhase.kind === "done";
  // Pause réseau : busy=false mais phase raw+background — Annuler doit rester visible.
  const showCancelRaw =
    importPhase.kind === "raw" &&
    (busy || importPhase.background === true);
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
          <div className="home">
            <p className="brand">Murmure</p>
            <h1 className="headline">Fil exact</h1>
            <p className="lede">
              1 fichier → 2 texte brut → 3 plan → 4 document → 5 validation.
              Aucun micro. Téléphone ou ordinateur — mêmes étapes.
            </p>
            <p className="lede sister-lede">
              Diarisation Plaud ultra-précise :{" "}
              <a
                className="sister-link"
                href={interlocuteursAppUrl("/mobile")}
                target="_blank"
                rel="noopener noreferrer"
              >
                Ouvrir Interlocuteurs
              </a>
              {" · "}
              <a
                className="sister-link"
                href={interlocuteursAppUrl()}
                target="_blank"
                rel="noopener noreferrer"
              >
                interlocuteurs.apps.grok.bot
              </a>
            </p>

            <ImportFlowStatus
              phase={importPhase}
              completedNotice={completedNotice}
            />

            {pendingResume && showFileStep && !busy ? (
              <section
                className="pipeline-panel"
                aria-label="Reprendre une retranscription"
              >
                <p className="pipeline-step-label">Reprise en attente</p>
                <p className="lede" style={{ marginTop: 0 }}>
                  Retranscription interrompue : « {pendingResume.fileName} »
                  {pendingResume.totalParts > 1
                    ? ` (partie ${pendingResume.nextIndex + 1}/${pendingResume.totalParts})`
                    : ""}
                  . Reprenez, abandonnez, ou choisissez un nouveau fichier.
                </p>
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: "0.6rem",
                    marginTop: "0.75rem",
                  }}
                >
                  <button
                    type="button"
                    className="solid-btn"
                    onClick={() => void startResumeFromJob(pendingResume)}
                  >
                    Reprendre
                  </button>
                  <button
                    type="button"
                    className="ghost-btn"
                    onClick={() => {
                      const id = pendingResume.id;
                      setPendingResume(null);
                      void clearImportJob(id).catch(() => undefined);
                    }}
                  >
                    Abandonner
                  </button>
                </div>
              </section>
            ) : null}

            {showFileStep ? (
              <ImportPanel
                busy={busy}
                onAudio={handleAudio}
                onCancelBusy={() => {
                  void cancelBusyImport();
                }}
              />
            ) : null}

            {showCancelRaw ? (
              <button
                type="button"
                className="ghost-btn"
                onClick={() => void cancelBusyImport()}
              >
                Annuler
              </button>
            ) : null}

            {importPhase.kind === "plan" && draft ? (
              <section className="pipeline-panel" aria-label="3. Choix du plan">
                <p className="pipeline-step-label">2 — Texte brut (intégral)</p>
                <label className="field">
                  <span className="sr-only">Texte brut complet</span>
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
                    ? " · diarisation vocale prête"
                    : " · diarisation vocale en cours si audio disponible"}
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
                Nouveau fichier (étape 1)
              </button>
            ) : null}

            <p className="mode-hint" role="status">
              {apiStatus == null
                ? "Vérification du mode…"
                : apiStatus.whisperReady
                  ? "Whisper + rédaction prêts."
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
