"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseVocabulary, type ImportOptions } from "./import-options";
import type { PeopleChoice } from "./people-memory";
import { dropSlices, reopenSpool } from "./slice-store";
import { pendingImport, pendingImports, type PendingImport } from "./import-store";
import { holdScreenAwake } from "./page-lifecycle";
import { hasPendingPiece } from "./cut-handoff";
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
  matchSlices,
  releaseImport,
  type GatewayParts,
} from "./diarize-chunks";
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
  },
) => Promise<void>;

/** An import that stopped and can carry on. */
export type PausedImport = { uploadId: string; title: string; needsFile: boolean; elsewhere: boolean };

type Finished = Awaited<ReturnType<typeof diarizeServerMp3Parts>>;

const READY = "Narration prête — ouvrez Murmure pour le résumé.";
const PAUSED = "Import en pause — la progression est gardée. Il reprendra au retour sur la page ou de la connexion.";

const lockName = (uploadId: string) => `interlocuteurs-import-${uploadId}`;
/** Imports this tab drives. */
const driven = new Set<string>();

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

function formatPickSize(bytes: number): string {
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
  const awaitingRef = useRef<{ file: File; gateway: GatewayParts } | null>(null);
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

  const listPaused = useCallback(async () => {
    const jobs = pendingImports().filter((j) => !unsavedRef.current.has(j.uploadId));
    setPaused(
      await Promise.all(
        jobs.map(async (j) => ({ uploadId: j.uploadId, title: j.title, needsFile: needsFileRef.current.has(j.uploadId), elsewhere: await heldElsewhere(j.uploadId) })),
      ),
    );
  }, []);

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
        if (e.type !== "focus" && !awaitingRef.current) await resumeRef.current?.(undefined, true);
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
  }, []);

  const finish = useCallback(() => {
    busyRef.current = false;
    setRemainingMs(null);
    setResumeNote(null);
    setBusy(false);
    void listPaused();
  }, [listPaused]);

  const callbacks = useMemo(
    () => ({
      onProgress: setStatusMsg,
      onRemaining: setRemainingMs,
      onResume: (detail: string) => setResumeNote((prev) => (detail ? `Reprise de l’import · ${detail}` : (prev ?? "Reprise de l’import"))),
      keepUntilSaved: true,
    }),
    [],
  );

  /** The import stays on the server until its result is in the history. */
  const save = useCallback(
    async ({ result, markdown, precision, uploadId, uploadParts }: Finished) => {
      pendingRetryRef.current = null;
      slicesRef.current.delete(uploadId);
      setAuthSessionLost(false);
      setResumeNote(null);
      setStatusMsg("Enregistrement dans l’historique…");
      unsavedRef.current.add(uploadId);
      await createResult({ result, markdown: markdown.trim() || "", precision, uploadParts }, uploadId, () => {
        unsavedRef.current.delete(uploadId);
        releaseImport(uploadId);
      });
      setStatusMsg(READY);
    },
    [createResult],
  );

  const pause = useCallback((err: unknown) => {
    if (isAuthSessionError(err)) {
      setAuthSessionLost(true);
      setStatusMsg(withStep(err instanceof Error ? err.message : AUTH_SESSION_MESSAGE, "import", "session"));
      return;
    }
    const message = err instanceof Error ? err.message : "";
    const tag = message.match(FAILURE_TAG)?.[0] ?? "";
    setStatusMsg(canResume(err) === "manual" ? `${message.slice(0, message.length - tag.length)} La progression est gardée.${tag}` : `${PAUSED}${tag}`);
  }, []);

  /** Carry on with an unfinished import, whose lock this tab holds. */
  const carryOn = useCallback(
    async (job: PendingImport, auto: boolean, picked?: File[]) => {
      const id = job.uploadId;
      needsFileRef.current.delete(id);
      let unlock: (() => void) | null = null;
      try {
        unlock = holdScreenAwake();
        const { point, saved: stored } = await findImport(job);
        if (stored) {
          releaseImport(id);
          if (await openResult(id)) setStatusMsg(READY);
          return;
        }
        let parts: File[] = picked ?? [];
        if (!picked && !point?.state?.uploaded) {
          const kept = slicesRef.current.get(id) ?? (job.spool ? await reopenSpool(job.spool, job.size, job.sliceBytes) : null);
          if (!kept || kept.length !== job.chunkTotal) {
            if (!point) {
              releaseImport(id);
              setStatusMsg(auto ? null : "Cet import a expiré. Réimportez le fichier.");
              return;
            }
            needsFileRef.current.add(id);
            setStatusMsg("Envoi interrompu — choisissez le même fichier pour continuer.");
            return;
          }
          parts = kept;
        }
        slicesRef.current.set(id, parts);
        clearResult();
        const out = await diarizeServerMp3Parts({
          ...callbacks,
          parts,
          title: job.title,
          engine: lockOpenAi ? "openai" : job.engine,
          resume: point ?? { job, state: null, progress: null, done: [], next: null },
        });
        void dropSlices(parts);
        await save(out);
      } catch (err) {
        if (canResume(err)) return pause(err);
        releaseImport(id);
        slicesRef.current.delete(id);
        setStatusMsg(withStep(err instanceof Error ? err.message : "Reprise impossible.", "reprise", "erreur locale"));
      } finally {
        unlock?.();
      }
    },
    [callbacks, clearResult, lockOpenAi, openResult, pause, save],
  );

  const resumeImport = useCallback(
    async (uploadId?: string, auto = false) => {
      if (busyRef.current) return;
      let job = uploadId ? pendingImport(uploadId) : null;
      if (!uploadId) {
        for (const j of pendingImports()) {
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
        if (!(await alone(chosen.uploadId, () => carryOn(chosen, auto)))) setStatusMsg("Cet import est en cours dans un autre onglet.");
      } finally {
        finish();
      }
    },
    [carryOn, finish, listPaused, start],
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
    for (const job of pendingImports()) {
      if (unsavedRef.current.has(job.uploadId) || (await heldElsewhere(job.uploadId))) continue;
      const same = await matchSlices(job, parts).catch(() => null);
      if (same) return { job, parts: same };
    }
    return null;
  }, []);

  const continueWith = useCallback(
    async (job: PendingImport, parts: File[]) => {
      start();
      setResumeNote("Reprise de l’import");
      setStatusMsg("Même fichier reconnu — reprise de l’import…");
      try {
        if (!(await alone(job.uploadId, () => carryOn(job, false, parts)))) setStatusMsg("Cet import est en cours dans un autre onglet.");
      } finally {
        finish();
      }
    },
    [carryOn, finish, start],
  );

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
          throw new Error(`Fichier trop volumineux (max ${sizeCap(UPLOAD_MAX_BYTES)}).`);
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
        pendingRetryRef.current = null;
        const attempt = { id: "", parts, free: async () => undefined as void };
        try {
          await save(
            await diarizePartsParallel({
              ...callbacks,
              onStart: async (id, sent) => {
                await attempt.free();
                attempt.id = id;
                attempt.parts = sent;
                attempt.free = await claim(id);
              },
              gateway,
              title: entryTitle,
              engine: effectiveEngine,
              options: optsRun?.options ?? { vocabulary: parseVocabulary(vocabulary) },
            }),
          );
        } catch (err) {
          if (!canResume(err)) throw err;
          slicesRef.current.set(attempt.id, attempt.parts);
          pause(err);
        } finally {
          await attempt.free();
        }
      } catch (err) {
        if (isAuthSessionError(err)) {
          setAuthSessionLost(true);
          if (gateway) pendingRetryRef.current = { file, gateway, options: optsRun?.options };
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
    [engine, lockOpenAi, refreshStatus, clearResult, vocabulary, start, finish, save, pause, callbacks],
  );

  runDiarizeRef.current = runDiarize;

  // An import left unfinished, e.g. when the tab was closed or reloaded, carries on.
  const ready = Boolean(apiStatus && (lockOpenAi ? apiStatus.openaiReady : apiStatus.openaiReady || apiStatus.precisionReady));
  const checkedRef = useRef(false);
  useEffect(() => {
    if (!ready || checkedRef.current) return;
    checkedRef.current = true;
    if (hasPendingPiece() || busyRef.current) void listPaused();
    else void resumeImport(undefined, true);
  }, [ready, resumeImport, listPaused]);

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
          throw new Error(`Fichier trop volumineux (max ${sizeCap(UPLOAD_MAX_BYTES)}).`);
        }
        const meta = await attachSniffedMetaToPickedFile(file);
        const check = await validatePlaudAudioFile(meta);
        if (!check.ok) throw new Error(check.detail ? `${check.error} ${check.detail}` : check.error);
        // Copy slices before the input is cleared: iOS drops the picker File then.
        const gateway = await ensureGatewayParts(meta, meta.name, undefined, (p) => {
          setStatusMsg(`Découpage · morceau ${p.index}/${p.total}…`);
        });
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
        setStatusMsg(null);
        busyRef.current = false;
        setBusy(false);
      } catch (err) {
        clearInput();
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
    [beginImport, sameAsPending, continueWith],
  );

  /** Start the waiting import; without a choice the people step is skipped. */
  const startImport = useCallback(
    async (choice?: PeopleChoice) => {
      const waiting = awaitingRef.current;
      if (!waiting) return;
      awaitingRef.current = null;
      setAwaiting(null);
      await runDiarize(waiting.file, {
        gatewayPrepared: waiting.gateway,
        options: {
          speakerCount: choice?.count,
          vocabulary: parseVocabulary(vocabulary),
          ...(choice?.people.length ? { people: choice.people, peopleInOrder: choice.inOrder } : {}),
        },
      });
    },
    [runDiarize, vocabulary],
  );

  const cancelImport = useCallback(() => {
    if (awaitingRef.current) void dropSlices(awaitingRef.current.gateway.parts);
    awaitingRef.current = null;
    setAwaiting(null);
  }, []);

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
    reopenPrivateAppSession(returnPath);
  }, [returnPath]);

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
    awaiting,
    startImport,
    cancelImport,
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
