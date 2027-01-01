"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { parseVocabulary, type ImportOptions } from "./import-options";
import type { PeopleChoice } from "./people-memory";
import { dropSlices, reopenSpool } from "./slice-store";
import { pendingImport, pendingImports, updateImport, type PendingImport } from "./import-store";
import { holdScreenAwake } from "./page-lifecycle";
import { hasPendingPiece, type ResumeHint } from "./cut-handoff";
import { bindSourceFile, heldSourceFile, holdSourceFile, loadSourceFile, restoreSourceFile } from "./source-audio";
import { ImportQueue, importQueue, savedQueueImports, STOPPED_MESSAGE, type QueueOutcome, type QueueSettings } from "./import-queue";
import {
  apiFetch,
  AUTH_SESSION_MESSAGE,
  AuthSessionError,
  isAuthSessionError,
  reopenPrivateAppSession,
} from "./api-fetch";
import { attachSniffedMetaToPickedFile, displayTitleFromFileName } from "./audio-file";
import { GATEWAY_MAX_BYTES, sizeCap, UPLOAD_MAX_BYTES } from "./client-audio-chunk";
import {
  canResume,
  diarizePartsParallel,
  diarizeServerMp3Parts,
  ensureGatewayParts,
  findImport,
  isRoomMissing,
  isUserStop,
  matchSlices,
  prepareAndPropose,
  releaseImport,
  throwIfStopped,
  userStopError,
  type GatewayParts,
} from "./diarize-chunks";
import type { CountProposal } from "../components/PeopleStep";
import { resultMeta } from "./history-types";
import { GatewayError, readJsonResponse } from "./http-json";
import { withBackgroundRetries } from "./transient-network";
import { validatePlaudAudioFile } from "./plaud-audio";
import { storeNow, useSavedResult } from "./use-history";

export type ApiStatus = {
  diarizeReady?: boolean;
  whisperReady?: boolean;
  precisionConfigured?: boolean;
  precisionReady?: boolean;
  precisionUrlSet?: boolean;
  precisionTokenSet?: boolean;
  openaiReady?: boolean;
  stageDbReady?: boolean;
  stageDbBackend?: "postgres" | "pglite" | "none";
  /** Phone-safe: OpenAI missing only — never DIARIZE_PRECISION / GPU copy. */
  setupHint?: string | null;
  /** Desktop sidecar panel only. */
  precisionSetupHint?: string | null;
  buildId?: string;
  primaryEngine?: string;
};

export type Engine = "precision" | "openai";

export type UseDiarizeOptions = {
  /** When true (phone, iPad), engine stays OpenAI — no sidecar path. */
  lockOpenAi?: boolean;
  /** Page to come back to after signing in again. */
  returnPath?: string;
};

const SESSION_LOST_STATUS: ApiStatus = {
  diarizeReady: false,
  precisionConfigured: false,
  precisionReady: false,
  precisionUrlSet: false,
  precisionTokenSet: false,
  // Do not fake OpenAI ready — phone must not enable import without a real status.
  openaiReady: false,
  setupHint:
    "Session Cursor requise — rouvrez l’app depuis Cursor (téléphone inclus).",
  precisionSetupHint: null,
};

type RunDiarizeFn = (
  file: File,
  optsRun?: {
    titleHint?: string;
    /** Slices already read from picker (before iOS input clear). */
    gatewayPrepared?: GatewayParts;
    options?: ImportOptions;
    /** Upload already prepared while the people step proposed a count. */
    uploadId?: string;
    /** Set for a file of the waiting list, which keeps its slices. */
    queued?: { engine: Engine; onStart: (uploadId: string) => void };
  },
) => Promise<QueueOutcome>;

/** An import that stopped and can carry on. */
export type PausedImport = { uploadId: string; title: string; needsFile: boolean; elsewhere: boolean };

type Finished = Awaited<ReturnType<typeof diarizeServerMp3Parts>>;

const READY = "Narration prête — ouvrez Murmure pour le résumé.";
const PAUSED = "Import en pause — la progression est gardée. Il reprendra au retour sur la page ou de la connexion.";

const UNSAVED = "La dernière diarisation n’a pas pu être enregistrée dans l’historique. Les autres fichiers restent en attente.";
const QUEUED_PAUSE = "L’import en cours est interrompu. Les autres fichiers restent en attente.";
const STOPPED_ALONE =
  "Traitement arrêté. Les fichiers déjà terminés restent dans l’historique. Ce fichier peut être repris ou abandonné.";

const lockName = (uploadId: string) => `interlocuteurs-import-${uploadId}`;
/** Imports this tab drives. */
const driven = new Set<string>();

/**
 * Progress of the queued file being imported. It outlives the page that
 * started it, so coming back from another page of the app shows it again.
 */
type Relay = { status: string | null; remaining: number | null; note: string | null };
let relay: Relay | null = null;
const relayListeners = new Set<() => void>();
function relayTo(change: Partial<Relay> | null) {
  relay = change ? { status: null, remaining: null, note: null, ...relay, ...change } : null;
  for (const l of relayListeners) l();
}
const onRelay = (l: () => void) => {
  relayListeners.add(l);
  return () => void relayListeners.delete(l);
};

/** Only one tab drives a given import. False when another one does. */
async function alone(uploadId: string, run: () => Promise<void>): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.locks) {
    await run();
    return true;
  }
  return navigator.locks.request(lockName(uploadId), { ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    driven.add(uploadId);
    try {
      await run();
    } finally {
      driven.delete(uploadId);
    }
    return true;
  });
}

/** Hold the lock of an import until the returned function is called. */
function claim(uploadId: string): Promise<() => Promise<void>> {
  return new Promise((resolve) => {
    const held = alone(uploadId, () => new Promise<void>((free) => resolve(() => (free(), held.then(() => undefined)))));
    held.catch(() => resolve(async () => undefined));
  });
}

async function heldElsewhere(uploadId: string): Promise<boolean> {
  if (driven.has(uploadId)) return false;
  try {
    const q = await navigator.locks?.query();
    return Boolean(q?.held?.some((l) => l.name === lockName(uploadId)));
  } catch {
    return false;
  }
}

const FAILURE_TAG = /\s\[[^\]]+ · [^\]]+\]$/;

/** Name the failing step and its status unless the error already does. */
function withStep(message: string, step: string, status: string): string {
  return FAILURE_TAG.test(message) ? message : `${message} [${step} · ${status}]`;
}

export function formatPickSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} Ko`;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} Go`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
}

export function useDiarize(
  defaultEngine: Engine = "openai",
  opts: UseDiarizeOptions = {},
) {
  const lockOpenAi = Boolean(opts.lockOpenAi);
  const returnPath = opts.returnPath ?? (lockOpenAi ? "/mobile" : "/desktop");
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [remainingMs, setRemainingMs] = useState<number | null>(null);
  const saved = useSavedResult();
  const { clear: clearResult, create: createResult, open: openResult } = saved;
  const [apiStatus, setApiStatus] = useState<ApiStatus | null>(null);
  const [engine, setEngine] = useState<Engine>(
    lockOpenAi ? "openai" : defaultEngine,
  );
  const [engineTouched, setEngineTouched] = useState(false);
  const [awaiting, setAwaiting] = useState<{ name: string; size: string } | null>(null);
  const awaitingRef = useRef<{ file: File; gateway: GatewayParts; uploadId?: string } | null>(null);
  const plaudRestRef = useRef<{ id: string; name: string }[]>([]);
  const [proposal, setProposal] = useState<CountProposal | null>(null);
  const [resumeHint, setResumeHint] = useState<ResumeHint | null>(null);
  const resumeReturnRef = useRef<string | null>(null);
  const proposalRef = useRef<CountProposal | null>(null);
  const setCountProposal = (next: CountProposal | null) => {
    proposalRef.current = next;
    setProposal(next);
  };
  const [queue] = useState(importQueue);
  const queueView = useSyncExternalStore(queue.subscribe, queue.snapshot, ImportQueue.serverSnapshot);
  /** The people step is open for the files just added to the waiting list. */
  const [drafting, setDrafting] = useState(() => queue.hasDrafts());
  const draftingRef = useRef(drafting);
  const relayed = useSyncExternalStore(onRelay, () => relay, () => null);
  /** A queued file started by an earlier page of this tab is still being imported. */
  const elsewhereHere = !busy && relayed ? relayed : null;
  const setDraft = useCallback((on: boolean) => {
    draftingRef.current = on;
    setDrafting(on);
  }, []);
  const [vocabulary, setVocabulary] = useState("");
  const [authSessionLost, setAuthSessionLost] = useState(false);
  const pendingRetryRef = useRef<{ file: File; gateway: GatewayParts; options?: ImportOptions } | null>(null);
  const retryingRef = useRef(false);
  const busyRef = useRef(false);
  const runDiarizeRef = useRef<RunDiarizeFn | null>(null);
  const statusFailureRef = useRef("réseau");
  const [resumeNote, setResumeNote] = useState<string | null>(null);
  const [paused, setPaused] = useState<PausedImport[]>([]);
  /** Slices of interrupted imports, while this page still has them. */
  const slicesRef = useRef(new Map<string, File[]>());
  const needsFileRef = useRef(new Set<string>());
  const unsavedRef = useRef(new Set<string>());
  const resumeRef = useRef<((uploadId?: string, auto?: boolean) => Promise<void>) | null>(null);
  const workAbort = useRef<AbortController | null>(null);
  const savingRef = useRef(false);
  const haltWork = useCallback(() => {
    if (savingRef.current) return;
    workAbort.current?.abort();
  }, []);
  const armWork = useCallback(() => {
    workAbort.current?.abort();
    const ac = new AbortController();
    workAbort.current = ac;
    return ac.signal;
  }, []);

  const listPaused = useCallback(async () => {
    // Imports of the waiting list are shown there.
    const listed = new Set(savedQueueImports());
    const jobs = pendingImports().filter((j) => !unsavedRef.current.has(j.uploadId) && !queue.owns(j.uploadId) && !listed.has(j.uploadId));
    setPaused(
      await Promise.all(
        jobs.map(async (j) => ({ uploadId: j.uploadId, title: j.title, needsFile: needsFileRef.current.has(j.uploadId), elsewhere: await heldElsewhere(j.uploadId) })),
      ),
    );
  }, [queue]);

  const applyStatus = useCallback(
    (d: ApiStatus) => {
      setApiStatus(d);
      setAuthSessionLost(false);
      if (lockOpenAi) {
        setEngine("openai");
        return;
      }
      if (engineTouched) return;
      // Desktop: prefer pyannote when ready; OpenAI until secrets exist.
      if (d.precisionReady) {
        setEngine("precision");
      } else if (d.openaiReady || defaultEngine === "openai") {
        setEngine("openai");
      }
    },
    [defaultEngine, engineTouched, lockOpenAi],
  );

  /**
   * Probe /api/status. Returns JSON status on success.
   * Throws AuthSessionError when the private gate answers HTML/302/401.
   * Returns null on other network failures (not a session-loss claim).
   */
  const refreshStatus = useCallback(async (): Promise<ApiStatus | null> => {
    try {
      const d = await withBackgroundRetries(
        async () => {
          statusFailureRef.current = "réseau";
          const r = await apiFetch("/api/status", { timeoutMs: 20_000 });
          statusFailureRef.current = `HTTP ${r.status}`;
          const body = await readJsonResponse<ApiStatus>(r, "Statut indisponible");
          if (!r.ok) throw new TypeError(body.setupHint || "Statut indisponible");
          return body;
        },
        { maxAttempts: 3 },
      );
      applyStatus(d);
      return d;
    } catch (err) {
      if (err instanceof GatewayError) statusFailureRef.current = `HTTP ${err.status}`;
      else if (err instanceof Error && err.name === "TimeoutError") statusFailureRef.current = "délai dépassé";
      if (isAuthSessionError(err)) {
        setAuthSessionLost(true);
        setApiStatus(SESSION_LOST_STATUS);
        throw err instanceof AuthSessionError
          ? err
          : new AuthSessionError(
              err instanceof Error ? err.message : AUTH_SESSION_MESSAGE,
            );
      }
      // Network / opaque failure — do not pretend OpenAI is ready, but do not
      // claim a Cursor session loss (that hid the reconnect CTA before).
      setAuthSessionLost(false);
      setApiStatus({
        ...SESSION_LOST_STATUS,
        setupHint:
          "Impossible de vérifier OpenAI. Vérifiez la connexion, puis rouvrez l’app depuis Cursor.",
      });
      return null;
    }
  }, [applyStatus]);

  useEffect(() => {
    void refreshStatus().catch(() => {
      /* auth/network — UI shows reconnect or setup hint */
    });
  }, [refreshStatus]);

  // After Cursor re-auth (or PWA resume), re-probe status and auto-retry import.
  useEffect(() => {
    if (typeof window === "undefined") return;

    const onResume = (e: Event) => {
      if (document.visibilityState === "hidden") return;
      void (async () => {
        let status: ApiStatus | null = null;
        try {
          status = await refreshStatus();
        } catch {
          return;
        }
        if (!status || retryingRef.current || busyRef.current) return;
        // Focus alone also fires when a file picker closes.
        if (e.type !== "focus" && !awaitingRef.current && !draftingRef.current) {
          await resumeRef.current?.(undefined, true);
          if (!busyRef.current && (status.openaiReady || (!lockOpenAi && status.precisionReady))) {
            queue.goOn();
            queue.wake();
          }
        }
        if (busyRef.current) return;
        const pending = pendingRetryRef.current;
        const run = runDiarizeRef.current;
        if (!pending || !run) return;
        retryingRef.current = true;
        pendingRetryRef.current = null;
        setStatusMsg("Session rétablie — reprise de l’import…");
        try {
          await run(pending.file, { gatewayPrepared: pending.gateway, options: pending.options });
        } finally {
          retryingRef.current = false;
        }
      })();
    };

    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    window.addEventListener("pageshow", onResume);
    window.addEventListener("online", onResume);
    return () => {
      window.removeEventListener("online", onResume);
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("focus", onResume);
      window.removeEventListener("pageshow", onResume);
    };
  }, [refreshStatus, queue, lockOpenAi]);

  const chooseEngine = useCallback(
    (next: Engine) => {
      if (lockOpenAi) {
        setEngine("openai");
        return;
      }
      setEngineTouched(true);
      setEngine(next);
    },
    [lockOpenAi],
  );

  const start = useCallback(() => {
    busyRef.current = true;
    setBusy(true);
    setRemainingMs(null);
    setResumeNote(null);
  }, []);

  const finish = useCallback(() => {
    busyRef.current = false;
    setRemainingMs(null);
    setResumeNote(null);
    setBusy(false);
    void listPaused();
    void queue.drive();
  }, [listPaused, queue]);

  const callbacks = useMemo(
    () => ({
      onProgress: (msg: string) => {
        setStatusMsg(msg);
        if (relay) relayTo({ status: msg });
      },
      onRemaining: (ms: number | null) => {
        setRemainingMs(ms);
        if (relay) relayTo({ remaining: ms });
      },
      onResume: (detail: string) => {
        const note = (prev: string | null) => (detail ? `Reprise de l’import · ${detail}` : (prev ?? "Reprise de l’import"));
        setResumeNote(note);
        if (relay) relayTo({ note: note(relay.note) });
      },
      keepUntilSaved: true,
    }),
    [],
  );

  /** The import stays on the server until its result is in the history. */
  const save = useCallback(
    async ({ result, markdown, precision, uploadId, uploadParts }: Finished): Promise<QueueOutcome> => {
      pendingRetryRef.current = null;
      slicesRef.current.delete(uploadId);
      setAuthSessionLost(false);
      setResumeNote(null);
      savingRef.current = true;
      setStatusMsg("Enregistrement dans l’historique…");
      unsavedRef.current.add(uploadId);
      await createResult({ result, markdown: markdown.trim() || "", precision, uploadParts }, uploadId, () => {
        unsavedRef.current.delete(uploadId);
        releaseImport(uploadId);
      });
      void bindSourceFile(uploadId);
      setStatusMsg(READY);
      return unsavedRef.current.has(uploadId) ? { kind: "unsaved", uploadId, message: UNSAVED } : { kind: "done", uploadId };
    },
    [createResult],
  );
  const endSave = useCallback(() => {
    savingRef.current = false;
  }, []);

  const pause = useCallback((err: unknown, uploadId: string): QueueOutcome => {
    const message = err instanceof Error ? err.message : "";
    let shown: string;
    if (isAuthSessionError(err)) {
      setAuthSessionLost(true);
      shown = withStep(message || AUTH_SESSION_MESSAGE, "import", "session");
    } else if (isUserStop(err)) {
      shown = STOPPED_ALONE;
    } else {
      const tag = message.match(FAILURE_TAG)?.[0] ?? "";
      shown = canResume(err) === "manual" ? message : `${PAUSED}${tag}`;
    }
    setStatusMsg(shown);
    return { kind: "paused", uploadId, message: isUserStop(err) ? STOPPED_MESSAGE : `${QUEUED_PAUSE} ${shown}` };
  }, []);

  /** Carry on with an unfinished import, whose lock this tab holds. */
  const carryOnOnce = useCallback(
    async (job: PendingImport, auto: boolean, picked?: File[], retain = false): Promise<QueueOutcome> => {
      const id = job.uploadId;
      needsFileRef.current.delete(id);
      let unlock: (() => void) | null = null;
      const signal = armWork();
      try {
        unlock = holdScreenAwake();
        throwIfStopped(signal);
        const { point, saved: stored } = await findImport(job, signal);
        if (stored) {
          releaseImport(id);
          if (await openResult(id)) setStatusMsg(READY);
          return { kind: "done", uploadId: id };
        }
        let parts: File[] = picked ?? [];
        if (retain && picked && picked.length !== job.chunkTotal) parts = (await matchSlices(job, picked)) ?? [];
        if ((!picked || (retain && !parts.length)) && !point?.state?.uploaded) {
          const kept = slicesRef.current.get(id) ?? (job.spool ? await reopenSpool(job.spool, job.size, job.sliceBytes) : null);
          if (!kept || kept.length !== job.chunkTotal) {
            if (retain && picked) {
              // The list still has the file: it starts over.
              releaseImport(id);
              return { kind: "again" };
            }
            if (!point || retain) {
              releaseImport(id);
              setStatusMsg(auto ? null : "Cet import a expiré. Réimportez le fichier.");
              return { kind: "failed", message: "Cet import a expiré. Réimportez le fichier." };
            }
            needsFileRef.current.add(id);
            setStatusMsg("Envoi interrompu — choisissez le même fichier pour continuer.");
            return { kind: "paused", uploadId: id, message: QUEUED_PAUSE };
          }
          parts = kept;
        }
        slicesRef.current.set(id, parts);
        clearResult();
        const out = await diarizeServerMp3Parts({
          ...callbacks,
          retainSlices: retain,
          parts,
          title: job.title,
          engine: lockOpenAi ? "openai" : job.engine,
          resume: point ?? { job, state: null, progress: null, done: [], next: null },
          signal,
        });
        if (!retain) void dropSlices(parts);
        return await save(out);
      } catch (err) {
        if (isUserStop(err) || workAbort.current?.signal.aborted) return pause(isUserStop(err) ? err : userStopError(), id);
        if (canResume(err)) return pause(err, id);
        releaseImport(id);
        slicesRef.current.delete(id);
        const message = withStep(err instanceof Error ? err.message : "Reprise impossible.", "reprise", "erreur locale");
        setStatusMsg(message);
        return { kind: isRoomMissing(err) ? "room" : "failed", message };
      } finally {
        unlock?.();
        endSave();
      }
    },
    [armWork, callbacks, clearResult, endSave, lockOpenAi, openResult, pause, save],
  );

  /** The waiting list says itself why a file waits or failed. */
  const shownInQueue = useCallback((o: QueueOutcome) => {
    if (o.kind === "room" || o.kind === "blocked" || o.kind === "failed" || o.kind === "paused") setStatusMsg(null);
    return o;
  }, []);

  const resumeImport = useCallback(
    async (uploadId?: string, auto = false) => {
      if (busyRef.current || queue.isRunning()) return;
      // The waiting list carries on with its own imports.
      if (uploadId && queue.resume(uploadId, auto)) return;
      let job = uploadId ? pendingImport(uploadId) : null;
      if (!uploadId) {
        const listed = new Set(savedQueueImports());
        for (const j of pendingImports()) {
          if (queue.owns(j.uploadId) || listed.has(j.uploadId)) continue;
          if (unsavedRef.current.has(j.uploadId) || (auto && (j.held || needsFileRef.current.has(j.uploadId)))) continue;
          if (await heldElsewhere(j.uploadId)) continue;
          job = j;
          break;
        }
      }
      if (!job || busyRef.current) return void listPaused();
      const chosen = job;
      start();
      setResumeNote("Reprise de l’import");
      setStatusMsg("Recherche de la progression enregistrée…");
      try {
        if (!(await alone(chosen.uploadId, async () => void (await carryOnOnce(chosen, auto))))) setStatusMsg("Cet import est en cours dans un autre onglet.");
      } finally {
        finish();
      }
    },
    [carryOnOnce, finish, listPaused, start, queue],
  );
  resumeRef.current = resumeImport;

  const abandonImport = useCallback(
    (uploadId: string) => {
      releaseImport(uploadId);
      const parts = slicesRef.current.get(uploadId);
      if (parts) void dropSlices(parts);
      slicesRef.current.delete(uploadId);
      needsFileRef.current.delete(uploadId);
      setStatusMsg("Import abandonné.");
      void listPaused();
    },
    [listPaused],
  );

  /** The unfinished import this file belongs to, if any. */
  const sameAsPending = useCallback(async (parts: File[]) => {
    const listed = new Set(savedQueueImports());
    for (const job of pendingImports()) {
      if (listed.has(job.uploadId) || queue.owns(job.uploadId)) continue;
      if (unsavedRef.current.has(job.uploadId) || (await heldElsewhere(job.uploadId))) continue;
      const same = await matchSlices(job, parts).catch(() => null);
      if (same) return { job, parts: same };
    }
    return null;
  }, [queue]);

  const continueWith = useCallback(
    async (job: PendingImport, parts: File[]) => {
      start();
      setResumeNote("Reprise de l’import");
      setStatusMsg("Même fichier reconnu — reprise de l’import…");
      try {
        if (!(await alone(job.uploadId, async () => void (await carryOnOnce(job, false, parts))))) setStatusMsg("Cet import est en cours dans un autre onglet.");
      } finally {
        finish();
      }
    },
    [carryOnOnce, finish, start],
  );

  const runDiarize = useCallback<RunDiarizeFn>(
    async (file, optsRun) => {
      start();
      if (!optsRun?.gatewayPrepared) {
        setStatusMsg(null);
      }
      clearResult();
      const queued = optsRun?.queued;
      let unreachable = false;
      const signal = armWork();

      let gateway: GatewayParts | null = optsRun?.gatewayPrepared ?? null;
      const awake = holdScreenAwake();
      let step = "vérification";
      try {
        throwIfStopped(signal);
        setStatusMsg("Vérification de la session Cursor…");
        const liveStatus = await refreshStatus();
        throwIfStopped(signal);
        if (liveStatus) statusFailureRef.current = "HTTP 200 indisponible";
        if (!liveStatus) {
          unreachable = true;
          throw new Error(
            "Impossible de vérifier la session. Vérifiez la connexion, rouvrez depuis Cursor, puis réessayez.",
          );
        }
        if (lockOpenAi && !liveStatus.openaiReady) {
          throw new Error(
            liveStatus.setupHint || "OPENAI_API_KEY manquante — ajoutez-la dans les secrets Cursor.",
          );
        }
        if (!lockOpenAi && !liveStatus.openaiReady && !liveStatus.precisionReady) {
          throw new Error(
            liveStatus.setupHint || liveStatus.precisionSetupHint || "Aucun moteur prêt (OpenAI ou précision).",
          );
        }

        // A slow or briefly unreachable database is retried by the import itself.
        if (liveStatus.stageDbBackend === "none") {
          throw new Error(liveStatus.setupHint || "Stockage temporaire audio non configuré sur le serveur.");
        }

        step = "lecture";
        if (!gateway?.remote && !file.size && !queued) throw new Error("Fichier audio vide.");
        if (!gateway?.remote && file.size > UPLOAD_MAX_BYTES) {
          throw new Error(`Fichier trop volumineux (max ${sizeCap(UPLOAD_MAX_BYTES)}).`);
        }

        holdSourceFile(file);
        const picked = gateway ? file : await attachSniffedMetaToPickedFile(file);
        const entryTitle = optsRun?.titleHint || displayTitleFromFileName(picked.name) || "Diarisation";

        // Desktop may select precision before secrets exist → OpenAI fallback.
        let effectiveEngine: Engine = lockOpenAi ? "openai" : (queued?.engine ?? engine);
        if (effectiveEngine === "precision" && !liveStatus.precisionReady) {
          if (!liveStatus.openaiReady) {
            throw new Error(liveStatus.setupHint || "Précision non prête et OpenAI indisponible.");
          }
          effectiveEngine = "openai";
          setStatusMsg("Précision non prête — diarisation OpenAI (secours)…");
        } else {
          setStatusMsg("Audio → envoi serveur par morceaux (sans décodage Safari)…");
        }

        if (!gateway) {
          const check = await validatePlaudAudioFile(picked);
          if (!check.ok) throw new Error(check.detail ? `${check.error} ${check.detail}` : check.error);
          gateway = await ensureGatewayParts(picked, picked.name, undefined, (p) => {
            setStatusMsg(`Découpage · morceau ${p.index}/${p.total}…`);
          }, signal);
        }
        throwIfStopped(signal);
        const { parts } = gateway;
        for (const p of parts) {
          if (p.size > GATEWAY_MAX_BYTES) {
            throw new Error(`Une partie dépasse encore ~${Math.round(GATEWAY_MAX_BYTES / 1024)} Ko (limite passerelle).`);
          }
        }

        step = "import";
        pendingRetryRef.current = null;
        const attempt = { id: "", parts, free: async () => undefined as void };
        try {
          const out = await diarizePartsParallel({
            ...callbacks,
            retainSlices: Boolean(queued),
            keepForRoom: !queued,
            onStart: async (id, sent) => {
              await attempt.free();
              attempt.id = id;
              attempt.parts = sent;
              queued?.onStart(id);
              attempt.free = await claim(id);
            },
            gateway,
            title: entryTitle,
            engine: effectiveEngine,
            options: optsRun?.options ?? { vocabulary: parseVocabulary(vocabulary) },
            signal,
            ...(await (async () => {
              const id = optsRun?.uploadId;
              if (!id) return {};
              const job = pendingImport(id);
              if (!job) return {};
              updateImport(id, { options: optsRun?.options ?? job.options });
              const found = await findImport(pendingImport(id) ?? job, signal);
              return found.point ? { uploadId: id, resume: found.point } : { uploadId: id };
            })()),
          });
          if (!queued) void dropSlices(attempt.parts);
          return await save(out);
        } catch (err) {
          if (isUserStop(err) || signal.aborted) {
            const stopped = isUserStop(err) ? err : userStopError();
            if (attempt.id) {
              if (!queued) slicesRef.current.set(attempt.id, attempt.parts);
              return pause(stopped, attempt.id);
            }
            setStatusMsg(STOPPED_ALONE);
            return queued ? { kind: "again" } : { kind: "failed", message: STOPPED_ALONE };
          }
          if (canResume(err)) {
            if (!queued) slicesRef.current.set(attempt.id, attempt.parts);
            return pause(err, attempt.id);
          }
          if (!queued) {
            if (isRoomMissing(err)) {
              // The file waits in the list until the server has room again.
              void queue.addPrepared(picked.name, file.size, gateway, { engine: effectiveEngine, options: optsRun?.options ?? { vocabulary: parseVocabulary(vocabulary) } });
              queue.waitForRoom();
              setStatusMsg(null);
              return { kind: "room", message: err instanceof Error ? err.message : "" };
            }
            void dropSlices(attempt.parts);
          }
          throw err;
        } finally {
          await attempt.free();
        }
      } catch (err) {
        if (isUserStop(err) || signal.aborted) {
          setStatusMsg(STOPPED_ALONE);
          return queued ? { kind: "again" } : { kind: "failed", message: STOPPED_ALONE };
        }
        if (isAuthSessionError(err)) {
          setAuthSessionLost(true);
          if (gateway && !queued) pendingRetryRef.current = { file, gateway, options: optsRun?.options };
          const message = withStep(
            err instanceof Error ? err.message : new AuthSessionError().message,
            step,
            step === "vérification" ? statusFailureRef.current : "session",
          );
          setStatusMsg(message);
          return { kind: "blocked", message };
        } else {
          const raw = withStep(
            err instanceof Error ? err.message : "Diarisation impossible.",
            step,
            step === "vérification" ? statusFailureRef.current : "erreur locale",
          );
          const tag = raw.match(FAILURE_TAG)?.[0] ?? "";
          const msg = /failed to fetch|load failed|networkerror|TypeError/i.test(
            raw,
          )
            ? `Connexion interrompue (Safari). Gardez l’écran allumé et réimportez le fichier Plaud.${tag}`
            : raw;
          setStatusMsg(msg);
          if (step === "vérification") return { kind: "blocked", message: msg, offline: unreachable };
          return { kind: isRoomMissing(err) ? "room" : "failed", message: msg };
        }
      } finally {
        awake();
        endSave();
        finish();
      }
    },
    [engine, lockOpenAi, refreshStatus, clearResult, vocabulary, start, finish, save, pause, callbacks, queue, armWork, endSave],
  );

  runDiarizeRef.current = runDiarize;

  // An import left unfinished, e.g. when the tab was closed or reloaded, carries on.
  const ready = Boolean(apiStatus && (lockOpenAi ? apiStatus.openaiReady : apiStatus.openaiReady || apiStatus.precisionReady));
  const checkedRef = useRef(false);
  useEffect(() => {
    if (!ready || checkedRef.current) return;
    checkedRef.current = true;
    const piece = hasPendingPiece();
    void queue.restore().then(async () => {
      if (piece || hasPendingPiece() || busyRef.current || draftingRef.current) void listPaused();
      else await resumeImport(undefined, true);
      // Waits while the people step is open.
      queue.goOn();
    });
  }, [ready, resumeImport, listPaused, queue]);

  useEffect(() => {
    void queue.restore();
  }, [queue]);

  useEffect(
    () =>
      queue.attach({
        idle: () => !busyRef.current && !awaitingRef.current && !draftingRef.current,
        run: async ({ name, title, gateway, settings, onStart }) => {
          relayTo({ status: "Vérification de la session Cursor…" });
          try {
            return shownInQueue(await runDiarizeRef.current!(new File([], name), { titleHint: title, gatewayPrepared: gateway, options: settings.options, queued: { engine: settings.engine, onStart } }));
          } finally {
            relayTo(null);
          }
        },
        resume: async (uploadId, gateway) => {
          const job = pendingImport(uploadId);
          if (!job) return { kind: "again" };
          let outcome: QueueOutcome = { kind: "paused", uploadId, message: "Cet import est en cours dans un autre onglet." };
          relayTo({ status: "Recherche de la progression enregistrée…", note: "Reprise de l’import" });
          start();
          setResumeNote("Reprise de l’import");
          setStatusMsg("Recherche de la progression enregistrée…");
          try {
            // The page being replaced may hold this lock a moment longer.
            for (let i = 0; i < 10 && (await heldElsewhere(uploadId)); i++) await new Promise((r) => setTimeout(r, 200));
            await alone(uploadId, async () => {
              outcome = await carryOnOnce(job, false, gateway?.parts, true);
            });
          } finally {
            slicesRef.current.delete(uploadId);
            relayTo(null);
            finish();
          }
          return shownInQueue(outcome);
        },
        abandon: (uploadId) => releaseImport(uploadId),
        halt: haltWork,
        save: (uploadId) => storeNow(uploadId),
      }),
    [queue, carryOnOnce, start, finish, shownInQueue, haltWork],
  );

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (!queue.hasVolatile()) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [queue]);

  // An import another tab drives becomes available here once that tab lets go.
  const elsewhere = paused.filter((p) => p.elsewhere).map((p) => p.uploadId).join(" ");
  useEffect(() => {
    if (!elsewhere || !navigator.locks) return;
    const stop = new AbortController();
    for (const id of elsewhere.split(" ")) {
      navigator.locks
        .request(lockName(id), { signal: stop.signal }, () => undefined)
        .then(() => {
          if (!stop.signal.aborted) void listPaused();
        })
        .catch(() => undefined);
    }
    return () => stop.abort();
  }, [elsewhere, listPaused]);

  const beginImport = useCallback((message: string, keepResult = false) => {
    start();
    setStatusMsg(message);
    if (!keepResult) clearResult();
  }, [clearResult, start]);

  const importPickedFile = useCallback(
    async (file: File, clearInput: () => void, hint?: ResumeHint | null) => {
      holdSourceFile(file);
      setResumeHint(hint ?? null);
      resumeReturnRef.current = hint ? (saved.entry?.id ?? null) : null;
      // A piece sent from /decoupe joins a waiting list that is already there.
      await queue.restore();
      if (queue.hasWork() || busyRef.current || awaitingRef.current || draftingRef.current) {
        setDraft(true);
        void queue.add([file], null, clearInput);
        return;
      }
      beginImport(
        `Fichier sélectionné (${formatPickSize(file.size)}) — préparation…`,
        Boolean(hint),
      );
      const signal = armWork();
      try {
        if (file.size > UPLOAD_MAX_BYTES) {
          throw new Error(`Fichier trop volumineux (max ${sizeCap(UPLOAD_MAX_BYTES)}).`);
        }
        const meta = await attachSniffedMetaToPickedFile(file);
        throwIfStopped(signal);
        const check = await validatePlaudAudioFile(meta);
        if (!check.ok) throw new Error(check.detail ? `${check.error} ${check.detail}` : check.error);
        // Copy slices before the input is cleared: iOS drops the picker File then.
        const gateway = await ensureGatewayParts(meta, meta.name, undefined, (p) => {
          setStatusMsg(`Découpage · morceau ${p.index}/${p.total}…`);
        }, signal);
        throwIfStopped(signal);
        clearInput();
        const earlier = await sameAsPending(gateway.parts);
        if (earlier) {
          void continueWith(earlier.job, earlier.parts);
          return;
        }
        // The slices are in memory; diarization waits for the people step.
        pendingRetryRef.current = null;
        awaitingRef.current = { file: meta, gateway };
        setAwaiting({ name: meta.name, size: formatPickSize(meta.size) });
        setCountProposal({ state: "running", count: null });
        setStatusMsg("Repérage du nombre de personnes…");
        start();
        const proposeSignal = armWork();
        try {
          const proposed = await prepareAndPropose({
            gateway,
            title: displayTitleFromFileName(meta.name) || "Diarisation",
            engine: lockOpenAi ? "openai" : engine,
            signal: proposeSignal,
            onProgress: (msg) => setStatusMsg(msg),
          });
          if (awaitingRef.current) awaitingRef.current = { ...awaitingRef.current, uploadId: proposed.uploadId };
          setCountProposal(proposed.speakerCount ? { state: "ready", count: proposed.speakerCount } : { state: "failed", count: null });
          setStatusMsg(null);
        } catch (err) {
          if (isUserStop(err) || proposeSignal.aborted) {
            setCountProposal({ state: "stopped", count: null });
            setStatusMsg("Repérage arrêté. Vous pouvez choisir le nombre de personnes.");
          } else {
            setCountProposal({ state: "failed", count: null });
            setStatusMsg(null);
          }
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      } catch (err) {
        clearInput();
        if (isUserStop(err) || signal.aborted || (err instanceof Error && err.name === "AbortError")) {
          busyRef.current = false;
          setBusy(false);
          setStatusMsg("Traitement arrêté. Vous pouvez choisir le fichier à nouveau.");
          return;
        }
        const raw =
          err instanceof Error ? err.message : "Import audio impossible.";
        const msg = /failed to fetch|load failed|networkerror/i.test(raw)
          ? "Connexion interrompue pendant la préparation. Gardez l’écran allumé et réessayez."
          : raw;
        busyRef.current = false;
        setBusy(false);
        if (isAuthSessionError(err)) {
          setAuthSessionLost(true);
        }
        setStatusMsg(withStep(msg, "lecture", "erreur locale"));
      }
    },
    [beginImport, sameAsPending, continueWith, queue, setDraft, armWork, start, lockOpenAi, engine, saved.entry?.id],
  );

  /** Any number of files: one alone takes the usual path, more go to the waiting list. */
  const importPlaudFiles = useCallback(
    async (files: { id: string; name: string }[]) => {
      if (!files.length) return;
      if (queue.hasWork() || busyRef.current || awaitingRef.current || draftingRef.current) {
        setStatusMsg("Terminez ou annulez l’import en cours avant de traiter d’autres enregistrements Plaud.");
        return;
      }
      const first = files[0]!;
      beginImport(`Téléchargement de « ${first.name} » depuis Plaud…`);
      const signal = armWork();
      try {
        const { pullPlaudRecording } = await import("./plaud-client");
        const pulled = await pullPlaudRecording(first.id, (msg) => setStatusMsg(msg), signal);
        throwIfStopped(signal);
        const gateway: GatewayParts = {
          parts: [],
          chunked: pulled.chunkTotal > 1,
          method: "server-mp3",
          uploadName: pulled.name,
          uploadMime: pulled.mime,
          ...(pulled.streamed ? { streamed: true } : {}),
          remote: { uploadId: pulled.uploadId, chunkTotal: pulled.chunkTotal, sliceBytes: pulled.sliceBytes, size: pulled.size },
        };
        const stub = new File([], pulled.name, { type: pulled.mime });
        pendingRetryRef.current = null;
        awaitingRef.current = { file: stub, gateway };
        plaudRestRef.current = files.slice(1);
        setAwaiting({ name: files.length > 1 ? `${pulled.name} et ${files.length - 1} autre${files.length > 2 ? "s" : ""}` : pulled.name, size: formatPickSize(pulled.size) });
        setCountProposal({ state: "running", count: null });
        setStatusMsg("Repérage du nombre de personnes…");
        start();
        const proposeSignal = armWork();
        try {
          const proposed = await prepareAndPropose({
            gateway,
            title: displayTitleFromFileName(pulled.name) || "Diarisation",
            engine: lockOpenAi ? "openai" : engine,
            signal: proposeSignal,
            onProgress: (msg) => setStatusMsg(msg),
          });
          if (awaitingRef.current) awaitingRef.current = { ...awaitingRef.current, uploadId: proposed.uploadId };
          setCountProposal(proposed.speakerCount ? { state: "ready", count: proposed.speakerCount } : { state: "failed", count: null });
          setStatusMsg(null);
        } catch (err) {
          if (isUserStop(err) || proposeSignal.aborted) {
            setCountProposal({ state: "stopped", count: null });
            setStatusMsg("Repérage arrêté. Vous pouvez choisir le nombre de personnes.");
          } else {
            setCountProposal({ state: "failed", count: null });
            setStatusMsg(null);
          }
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      } catch (err) {
        busyRef.current = false;
        setBusy(false);
        if (isUserStop(err) || signal.aborted || (err instanceof Error && err.name === "AbortError")) {
          setStatusMsg("Traitement arrêté. Vous pouvez choisir les enregistrements à nouveau.");
          return;
        }
        if (isAuthSessionError(err)) setAuthSessionLost(true);
        setStatusMsg(err instanceof Error ? err.message : "Téléchargement Plaud impossible.");
      }
    },
    [beginImport, queue, armWork, start, lockOpenAi, engine],
  );

  const importPickedFiles = useCallback(
    async (files: File[], clearInput: () => void) => {
      if (!files.length) return;
      const single = awaitingRef.current;
      const working = busyRef.current || queue.snapshot().active;
      if (files.length === 1 && !single && !working && !draftingRef.current && !queue.hasWork()) {
        await importPickedFile(files[0]!, clearInput);
        return;
      }
      if (single) {
        haltWork();
        if (single.uploadId) releaseImport(single.uploadId);
        awaitingRef.current = null;
        setAwaiting(null);
        setCountProposal(null);
        void queue.addPrepared(single.file.name, single.file.size, single.gateway, null);
      }
      if (!busyRef.current) setStatusMsg(null);
      // Each group of files gets its own people step, also while an import runs.
      setDraft(true);
      // iOS drops the picked files once the input is cleared: the list clears it when done with them.
      await queue.add(files, null, clearInput);
    },
    [importPickedFile, queue, setDraft, haltWork],
  );

  /** Start the waiting import; without a choice the people step is skipped. */
  const startImport = useCallback(
    async (choice?: PeopleChoice) => {
      const locked = Boolean(choice?.count);
      const options: ImportOptions = {
        speakerCount: choice?.count,
        vocabulary: parseVocabulary(vocabulary),
        ...(choice?.people.length ? { people: choice.people, peopleInOrder: choice.inOrder } : {}),
        ...(locked ? { speakerLock: true } : {}),
      };
      if (draftingRef.current) {
        setDraft(false);
        const settings: QueueSettings = { engine: lockOpenAi ? "openai" : engine, options };
        queue.confirm(settings);
        return;
      }
      const waiting = awaitingRef.current;
      if (!waiting) return;
      haltWork();
      awaitingRef.current = null;
      setAwaiting(null);
      setCountProposal(null);
      setResumeHint(null);
      resumeReturnRef.current = null;
      clearResult();
      await runDiarize(waiting.file, { gatewayPrepared: waiting.gateway, options, uploadId: waiting.uploadId });
      const rest = plaudRestRef.current;
      plaudRestRef.current = [];
      for (const item of rest) {
        if (busyRef.current) break;
        beginImport(`Téléchargement de « ${item.name} » depuis Plaud…`);
        const signal = armWork();
        try {
          const { pullPlaudRecording } = await import("./plaud-client");
          const pulled = await pullPlaudRecording(item.id, (msg) => setStatusMsg(msg), signal);
          const gateway: GatewayParts = {
            parts: [],
            chunked: pulled.chunkTotal > 1,
            method: "server-mp3",
            uploadName: pulled.name,
            uploadMime: pulled.mime,
            ...(pulled.streamed ? { streamed: true } : {}),
            remote: { uploadId: pulled.uploadId, chunkTotal: pulled.chunkTotal, sliceBytes: pulled.sliceBytes, size: pulled.size },
          };
          await runDiarize(new File([], pulled.name, { type: pulled.mime }), { gatewayPrepared: gateway, options, uploadId: pulled.uploadId, titleHint: item.name });
        } catch (err) {
          setStatusMsg(err instanceof Error ? err.message : "Téléchargement Plaud impossible.");
          break;
        }
      }
    },
    [runDiarize, vocabulary, queue, setDraft, engine, lockOpenAi, haltWork, beginImport, armWork],
  );

  const cancelImport = useCallback(() => {
    if (draftingRef.current) {
      setDraft(false);
      queue.cancelDrafts();
      void queue.drive();
      return;
    }
    if (awaitingRef.current) {
      haltWork();
      if (awaitingRef.current.uploadId) releaseImport(awaitingRef.current.uploadId);
      void dropSlices(awaitingRef.current.gateway.parts);
    }
    awaitingRef.current = null;
    plaudRestRef.current = [];
    setAwaiting(null);
    setCountProposal(null);
    setResumeHint(null);
    const back = resumeReturnRef.current;
    resumeReturnRef.current = null;
    if (back) void restoreSourceFile(back);
    void queue.drive();
  }, [queue, setDraft, haltWork]);

  const drafts = drafting ? queueView.items.filter((i) => i.draft) : [];
  const draftCount = drafts.filter((i) => i.state !== "failed").length;
  const draftBytes = drafts.reduce((n, i) => n + (i.state === "failed" ? 0 : i.size), 0);
  const draftLoading = drafts.some((i) => i.state === "loading");
  // Every file of the list was removed by hand.
  useEffect(() => {
    if (drafting && !drafts.length) {
      setDraft(false);
      void queue.drive();
    }
  }, [drafting, drafts.length, queue, setDraft]);
  // Drafts stay with the list across pages of the app, and pieces cut on /decoupe arrive as drafts.
  useEffect(() => {
    if (!drafting && queueView.items.some((i) => i.draft)) setDraft(true);
  }, [drafting, queueView, setDraft]);

  const reopen = useCallback(
    async (id: string) => {
      if (busyRef.current || queue.isRunning()) return false;
      if (!(await openResult(id))) return false;
      setStatusMsg("Diarisation rouverte depuis l’historique.");
      return true;
    },
    [openResult, queue],
  );

  const [redoNeedsFile, setRedoNeedsFile] = useState(false);

  const redoWithFile = useCallback(
    async (file: File) => {
      setRedoNeedsFile(false);
      await importPickedFile(file, () => undefined);
    },
    [importPickedFile],
  );

  const redoAnalysis = useCallback(async () => {
    if (busyRef.current || queue.isRunning()) return;
    const id = saved.entry?.id ?? null;
    const file = id ? await loadSourceFile(id) : heldSourceFile();
    if (!file) {
      setRedoNeedsFile(true);
      setStatusMsg("L’enregistrement d’origine n’est plus sur cet appareil. Choisissez-le pour refaire la diarisation, sans repartir d’un autre fichier.");
      return;
    }
    setRedoNeedsFile(false);
    await importPickedFile(file, () => undefined);
  }, [importPickedFile, queue, saved.entry?.id]);

  const stopWork = useCallback(() => {
    if (savingRef.current) {
      queue.stop();
      setStatusMsg("L’enregistrement en cours se termine : ce fichier rejoint l’historique. Le reste du traitement s’arrête ensuite.");
      return;
    }
    haltWork();
    queue.stop();
  }, [haltWork, queue]);

  const reportError = useCallback((message: string) => {
    busyRef.current = false;
    setBusy(false);
    if (isAuthSessionError(new Error(message))) {
      setAuthSessionLost(true);
    }
    setStatusMsg(message);
  }, []);

  const reconnectSession = useCallback(() => {
    setStatusMsg("Ouverture de la connexion Cursor…");
    reopenPrivateAppSession(returnPath);
  }, [returnPath]);

  return {
    busy: busy || Boolean(elsewhereHere),
    statusMsg: elsewhereHere ? elsewhereHere.status : statusMsg,
    remainingMs: elsewhereHere ? elsewhereHere.remaining : remainingMs,
    resumeNote: elsewhereHere ? elsewhereHere.note : resumeNote,
    paused,
    resumeImport,
    abandonImport,
    saved,
    title: saved.entry?.result.title ?? "Diarisation",
    result: saved.entry?.result ?? null,
    meta: saved.entry ? resultMeta(saved.entry, lockOpenAi) : null,
    apiStatus,
    engine,
    setEngine: chooseEngine,
    awaiting: drafting
      ? { name: `${draftCount} fichier${draftCount > 1 ? "s" : ""} en attente`, size: formatPickSize(draftBytes) }
      : awaiting,
    queue: queueView,
    queueDraft: drafting ? { count: draftCount, loading: draftLoading, more: queueView.items.some((i) => !i.draft && i.state !== "done" && i.state !== "failed") } : null,
    canStop: busy || Boolean(elsewhereHere) || queueView.active,
    stopWork,
    startQueue: () => queue.start(),
    stopQueue: () => stopWork(),
    clearQueue: () => queue.clear(),
    removeQueued: (id: string) => queue.remove(id),
    abandonQueued: (id: string) => {
      const item = queue.snapshot().items.find((i) => i.id === id);
      if (item?.uploadId) abandonImport(item.uploadId);
      queue.remove(id);
    },
    retryQueued: (id: string) => queue.retry(id),
    startImport,
    cancelImport,
    proposal,
    resumeHint,
    vocabulary,
    setVocabulary,
    showMd: saved.showMd,
    setShowMd: saved.setShowMd,
    markdown: saved.entry?.markdown ?? "",
    setMarkdown: saved.setMarkdown,
    runDiarize,
    importPickedFile,
    importPickedFiles,
    redoAnalysis,
    redoWithFile,
    redoNeedsFile,
    importPlaudFiles,
    beginImport,
    onRename: saved.rename,
    reopen,
    reportError,
    authSessionLost,
    reconnectSession,
    refreshStatus,
  };
}
