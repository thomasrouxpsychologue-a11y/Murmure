"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseSpeakerCount, parseVocabulary } from "./import-options";
import {
  apiFetch,
  AUTH_SESSION_MESSAGE,
  AuthSessionError,
  isAuthSessionError,
  reopenPrivateAppSession,
} from "./api-fetch";
import { attachSniffedMetaToPickedFile, displayTitleFromFileName } from "./audio-file";
import { GATEWAY_MAX_BYTES, UPLOAD_MAX_BYTES } from "./client-audio-chunk";
import {
  canResume,
  diarizePartsParallel,
  diarizeServerMp3Parts,
  ensureGatewayParts,
  findImport,
  matchSlices,
  releaseImport,
  type GatewayParts,
  type ResumePoint,
} from "./diarize-chunks";
import { loadSlices, pendingImport, type PendingImport } from "./import-store";
import { holdScreenAwake } from "./page-lifecycle";
import { resultMeta } from "./history-types";
import { GatewayError, readJsonResponse } from "./http-json";
import { withBackgroundRetries } from "./transient-network";
import { validatePlaudAudioFile } from "./plaud-audio";
import { useSavedResult } from "./use-history";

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
  /** When true (phone), engine stays OpenAI — no sidecar path. */
  lockOpenAi?: boolean;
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
  },
) => Promise<void>;

/** An import that stopped and can carry on. */
export type PausedImport = { title: string; needsFile: boolean };

type Finished = Awaited<ReturnType<typeof diarizeServerMp3Parts>>;

const READY = "Narration prête — ouvrez Murmure pour le résumé.";
const PAUSED = "Import en pause — la progression est gardée. Il reprendra au retour sur la page ou de la connexion.";

/** Only one tab drives the unfinished import. */
async function alone(run: () => Promise<void>): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.locks) {
    await run();
    return true;
  }
  return navigator.locks.request("interlocuteurs-import", { ifAvailable: true }, async (lock) => {
    if (lock) await run();
    return Boolean(lock);
  });
}

const FAILURE_TAG = /\s\[[^\]]+ · [^\]]+\]$/;

/** Name the failing step and its status unless the error already does. */
function withStep(message: string, step: string, status: string): string {
  return FAILURE_TAG.test(message) ? message : `${message} [${step} · ${status}]`;
}

function formatPickSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} Ko`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
}

export function useDiarize(
  defaultEngine: Engine = "openai",
  opts: UseDiarizeOptions = {},
) {
  const lockOpenAi = Boolean(opts.lockOpenAi);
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
  const [speakerCount, setSpeakerCount] = useState("");
  const [vocabulary, setVocabulary] = useState("");
  const [authSessionLost, setAuthSessionLost] = useState(false);
  const pendingRetryRef = useRef<{ file: File; gateway: GatewayParts } | null>(null);
  const retryingRef = useRef(false);
  const busyRef = useRef(false);
  const runDiarizeRef = useRef<RunDiarizeFn | null>(null);
  const statusFailureRef = useRef("réseau");
  const [resumeNote, setResumeNote] = useState<string | null>(null);
  const [paused, setPaused] = useState<PausedImport | null>(null);
  /** Slices of the import in progress, while this page still has them. */
  const slicesRef = useRef<{ uploadId: string; parts: File[] } | null>(null);
  const resumeRef = useRef<((auto: boolean) => Promise<void>) | null>(null);
  const unsavedRef = useRef<string | null>(null);
  const waitingFileRef = useRef(false);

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
        if (pendingImport()) {
          // Focus alone also fires when a file picker closes.
          if (e.type !== "focus") await resumeRef.current?.(true);
          return;
        }
        const pending = pendingRetryRef.current;
        const run = runDiarizeRef.current;
        if (!pending || !run) return;
        retryingRef.current = true;
        pendingRetryRef.current = null;
        setStatusMsg("Session rétablie — reprise de l’import…");
        try {
          await run(pending.file, { gatewayPrepared: pending.gateway });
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
  }, [refreshStatus]);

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
    setPaused(null);
    waitingFileRef.current = false;
  }, []);

  const finish = useCallback(() => {
    busyRef.current = false;
    setRemainingMs(null);
    setResumeNote(null);
    setBusy(false);
  }, []);

  const callbacks = useMemo(
    () => ({
      onProgress: setStatusMsg,
      onRemaining: setRemainingMs,
      onResume: (detail: string) => setResumeNote(`Reprise de l’import${detail ? ` · ${detail}` : ""}`),
      keepUntilSaved: true,
    }),
    [],
  );

  /** The import stays on the server until its result is in the history. */
  const save = useCallback(
    async ({ result, markdown, precision, uploadId, uploadParts }: Finished) => {
      pendingRetryRef.current = null;
      slicesRef.current = null;
      setAuthSessionLost(false);
      setResumeNote(null);
      setStatusMsg("Enregistrement dans l’historique…");
      unsavedRef.current = uploadId;
      await createResult({ result, markdown: markdown.trim() || "", precision, uploadParts }, uploadId, () => {
        if (unsavedRef.current === uploadId) unsavedRef.current = null;
        releaseImport(uploadId);
      });
      setStatusMsg(READY);
    },
    [createResult],
  );

  const pause = useCallback((job: PendingImport, err: unknown) => {
    setPaused({ title: job.session.title, needsFile: false });
    if (isAuthSessionError(err)) {
      setAuthSessionLost(true);
      setStatusMsg(withStep(err instanceof Error ? err.message : AUTH_SESSION_MESSAGE, "import", "session"));
      return;
    }
    const tag = (err instanceof Error && err.message.match(FAILURE_TAG)?.[0]) || "";
    setStatusMsg(`${PAUSED}${tag}`);
  }, []);

  /** Carry on with an unfinished import. False when it cannot go on. */
  const carryOn = useCallback(
    async (job: PendingImport, picked?: File[]): Promise<"done" | "waiting" | "gone" | "other"> => {
      let point: ResumePoint | null;
      try {
        const found = await findImport(job);
        if (found.saved) {
          releaseImport(job.uploadId);
          if (picked) return "gone";
          if (await openResult(job.uploadId)) setStatusMsg(READY);
          return "done";
        }
        point = found.point;
      } catch (err) {
        if (!canResume(err)) throw err;
        pause(job, err);
        return "waiting";
      }
      const current = point?.job ?? job;
      let parts: File[] = [];
      if (picked) {
        const same = await matchSlices(current, picked);
        if (!same) return "other";
        parts = same;
      } else if (!point?.state?.uploaded) {
        const mine = slicesRef.current?.uploadId === current.uploadId ? slicesRef.current.parts : null;
        const stored = mine ?? (await loadSlices(current.uploadId, current.uploadName, current.uploadMime));
        if (!stored) {
          if (!point) {
            releaseImport(current.uploadId);
            return "gone";
          }
          waitingFileRef.current = true;
          setPaused({ title: current.session.title, needsFile: true });
          setStatusMsg("Envoi interrompu — choisissez le même fichier pour continuer.");
          return "waiting";
        }
        parts = stored;
      }
      slicesRef.current = { uploadId: current.uploadId, parts };
      clearResult();
      try {
        const out = await diarizeServerMp3Parts({
          ...callbacks,
          parts,
          title: current.session.title,
          engine: lockOpenAi ? "openai" : current.session.engine,
          resume: point ?? { job: current, state: null, progress: null },
        });
        await save(out);
      } catch (err) {
        if (!canResume(err)) throw err;
        pause(current, err);
        return "waiting";
      }
      return "done";
    },
    [callbacks, clearResult, lockOpenAi, openResult, pause, save],
  );

  const resumeImport = useCallback(
    async (auto = false) => {
      const job = pendingImport();
      if (!job || busyRef.current) return;
      if (unsavedRef.current === job.uploadId) return;
      if (auto && waitingFileRef.current) return;
      start();
      setResumeNote("Reprise de l’import");
      setStatusMsg("Recherche de la progression enregistrée…");
      const awake = holdScreenAwake();
      try {
        const ran = await alone(async () => {
          if ((await carryOn(job)) === "gone") {
            releaseImport(job.uploadId);
            setStatusMsg(auto ? null : "Cet import a expiré. Réimportez le fichier.");
          }
        });
        if (!ran) {
          setPaused({ title: job.session.title, needsFile: false });
          setStatusMsg("Cet import est en cours dans un autre onglet.");
        }
      } catch (err) {
        releaseImport(job.uploadId);
        setStatusMsg(withStep(err instanceof Error ? err.message : "Reprise impossible.", "reprise", "erreur locale"));
      } finally {
        awake();
        finish();
      }
    },
    [carryOn, finish, start],
  );
  resumeRef.current = resumeImport;

  const abandonImport = useCallback(() => {
    const job = pendingImport();
    if (job) releaseImport(job.uploadId);
    slicesRef.current = null;
    waitingFileRef.current = false;
    setPaused(null);
    setStatusMsg("Import abandonné.");
  }, []);

  const runDiarize = useCallback<RunDiarizeFn>(
    async (file, optsRun) => {
      start();
      if (!optsRun?.gatewayPrepared) {
        setStatusMsg(null);
      }
      clearResult();

      let gateway: GatewayParts | null = optsRun?.gatewayPrepared ?? null;
      const awake = holdScreenAwake();
      let step = "vérification";
      try {
        setStatusMsg("Vérification de la session Cursor…");
        const liveStatus = await refreshStatus();
        if (liveStatus) statusFailureRef.current = "HTTP 200 indisponible";
        if (!liveStatus) {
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
        if (!file.size) throw new Error("Fichier audio vide.");
        if (file.size > UPLOAD_MAX_BYTES) {
          throw new Error(`Fichier trop volumineux (max ${Math.round(UPLOAD_MAX_BYTES / (1024 * 1024))} Mo).`);
        }

        const picked = gateway ? file : await attachSniffedMetaToPickedFile(file);
        const entryTitle = optsRun?.titleHint || displayTitleFromFileName(picked.name) || "Diarisation";

        // Desktop may select precision before secrets exist → OpenAI fallback.
        let effectiveEngine: Engine = lockOpenAi ? "openai" : engine;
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
          });
        }
        const { parts } = gateway;
        for (const p of parts) {
          if (p.size > GATEWAY_MAX_BYTES) {
            throw new Error(`Une partie dépasse encore ~${Math.round(GATEWAY_MAX_BYTES / 1024)} Ko (limite passerelle).`);
          }
        }

        step = "import";
        const prepared = gateway;
        const ran = await alone(async () => {
          const earlier = pendingImport();
          if (earlier) {
            // Picking the same file again carries on; another file replaces it.
            const outcome = await carryOn(earlier, parts);
            if (outcome === "done" || outcome === "waiting") return;
            if (outcome === "other") releaseImport(earlier.uploadId);
          }
          try {
            await save(
              await diarizePartsParallel({
                ...callbacks,
                gateway: prepared,
                title: entryTitle,
                engine: effectiveEngine,
                options: { speakerCount: parseSpeakerCount(speakerCount), vocabulary: parseVocabulary(vocabulary) },
              }),
            );
          } catch (err) {
            const job = pendingImport();
            if (!job || !canResume(err)) throw err;
            if (job.chunkTotal === parts.length) slicesRef.current = { uploadId: job.uploadId, parts };
            pause(job, err);
          }
        });
        if (!ran) throw new Error("Un autre import est en cours dans un autre onglet.");
      } catch (err) {
        const left = pendingImport();
        if (left && unsavedRef.current !== left.uploadId) setPaused({ title: left.session.title, needsFile: false });
        if (isAuthSessionError(err)) {
          setAuthSessionLost(true);
          if (gateway) pendingRetryRef.current = { file, gateway };
          setStatusMsg(
            withStep(
              err instanceof Error ? err.message : new AuthSessionError().message,
              step,
              step === "vérification" ? statusFailureRef.current : "session",
            ),
          );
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
        }
      } finally {
        awake();
        finish();
      }
    },
    [engine, lockOpenAi, refreshStatus, clearResult, speakerCount, vocabulary, start, finish, carryOn, save, callbacks, pause],
  );

  runDiarizeRef.current = runDiarize;

  // An import left unfinished, e.g. when iOS reloaded the tab, carries on.
  const ready = Boolean(apiStatus && (lockOpenAi ? apiStatus.openaiReady : apiStatus.openaiReady || apiStatus.precisionReady));
  const checkedRef = useRef(false);
  useEffect(() => {
    if (!ready || checkedRef.current) return;
    checkedRef.current = true;
    void resumeImport(true);
  }, [ready, resumeImport]);

  const beginImport = useCallback((message: string) => {
    start();
    setStatusMsg(message);
    clearResult();
  }, [clearResult, start]);

  const importPickedFile = useCallback(
    async (file: File, clearInput: () => void) => {
      beginImport(
        `Fichier sélectionné (${formatPickSize(file.size)}) — préparation…`,
      );
      try {
        if (file.size > UPLOAD_MAX_BYTES) {
          throw new Error(`Fichier trop volumineux (max ${Math.round(UPLOAD_MAX_BYTES / (1024 * 1024))} Mo).`);
        }
        const meta = await attachSniffedMetaToPickedFile(file);
        const check = await validatePlaudAudioFile(meta);
        if (!check.ok) throw new Error(check.detail ? `${check.error} ${check.detail}` : check.error);
        // Copy slices before the input is cleared: iOS drops the picker File then.
        const gateway = await ensureGatewayParts(meta, meta.name, undefined, (p) => {
          setStatusMsg(`Découpage · morceau ${p.index}/${p.total}…`);
        });
        clearInput();
        await runDiarize(meta, { gatewayPrepared: gateway });
      } catch (err) {
        clearInput();
        const raw =
          err instanceof Error ? err.message : "Import audio impossible.";
        const msg = /failed to fetch|load failed|networkerror/i.test(raw)
          ? "Connexion interrompue pendant la préparation. Gardez l’écran allumé et réessayez."
          : raw;
        finish();
        const job = pendingImport();
        if (job && unsavedRef.current !== job.uploadId) setPaused({ title: job.session.title, needsFile: false });
        if (isAuthSessionError(err)) {
          setAuthSessionLost(true);
        }
        setStatusMsg(withStep(msg, "lecture", "erreur locale"));
      }
    },
    [beginImport, runDiarize, finish],
  );

  const reopen = useCallback(
    async (id: string) => {
      if (busyRef.current) return false;
      if (!(await openResult(id))) return false;
      setStatusMsg("Diarisation rouverte depuis l’historique.");
      return true;
    },
    [openResult],
  );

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
    reopenPrivateAppSession(lockOpenAi ? "/mobile" : "/desktop");
  }, [lockOpenAi]);

  return {
    busy,
    statusMsg,
    remainingMs,
    resumeNote,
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
    speakerCount,
    setSpeakerCount,
    vocabulary,
    setVocabulary,
    showMd: saved.showMd,
    setShowMd: saved.setShowMd,
    markdown: saved.entry?.markdown ?? "",
    setMarkdown: saved.setMarkdown,
    runDiarize,
    importPickedFile,
    beginImport,
    onRename: saved.rename,
    reopen,
    reportError,
    authSessionLost,
    reconnectSession,
    refreshStatus,
  };
}
