"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { parseVocabulary, type ImportOptions } from "./import-options";
import type { PeopleChoice } from "./people-memory";
import { dropSlices } from "./slice-store";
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
  diarizePartsParallel,
  ensureGatewayParts,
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

  busyRef.current = busy;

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

    const onResume = () => {
      if (document.visibilityState === "hidden") return;
      void (async () => {
        let status: ApiStatus | null = null;
        try {
          status = await refreshStatus();
        } catch {
          return;
        }
        if (!status || retryingRef.current || busyRef.current) return;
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
    return () => {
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

  const runDiarize = useCallback<RunDiarizeFn>(
    async (file, optsRun) => {
      setBusy(true);
      setRemainingMs(null);
      if (!optsRun?.gatewayPrepared) {
        setStatusMsg(null);
      }
      clearResult();

      let gateway: GatewayParts | null = optsRun?.gatewayPrepared ?? null;
      let wakeLock: { release: () => Promise<void> } | null = null;
      let step = "vérification";
      try {
        try {
          const wl = (navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } }).wakeLock;
          wakeLock = (await wl?.request("screen")) ?? null;
        } catch {
          /* optional */
        }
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
        const { result: built, markdown: md, precision } = await diarizePartsParallel({
          gateway,
          title: entryTitle,
          engine: effectiveEngine,
          onProgress: setStatusMsg,
          options: optsRun?.options ?? { vocabulary: parseVocabulary(vocabulary) },
          onRemaining: setRemainingMs,
        });

        pendingRetryRef.current = null;
        setAuthSessionLost(false);
        setStatusMsg("Enregistrement dans l’historique…");
        await createResult({
          result: built,
          markdown: md.trim() || "",
          precision,
          uploadParts: parts.length,
        });
        setStatusMsg("Narration prête — ouvrez Murmure pour le résumé.");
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
        void wakeLock?.release().catch(() => undefined);
        setRemainingMs(null);
        setBusy(false);
      }
    },
    [engine, lockOpenAi, refreshStatus, clearResult, createResult, vocabulary],
  );

  runDiarizeRef.current = runDiarize;

  const beginImport = useCallback((message: string) => {
    setBusy(true);
    setStatusMsg(message);
    clearResult();
  }, [clearResult]);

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
        // The slices are in memory; diarization waits for the people step.
        pendingRetryRef.current = null;
        awaitingRef.current = { file: meta, gateway };
        setAwaiting({ name: meta.name, size: formatPickSize(meta.size) });
        setStatusMsg(null);
        setBusy(false);
      } catch (err) {
        clearInput();
        const raw =
          err instanceof Error ? err.message : "Import audio impossible.";
        const msg = /failed to fetch|load failed|networkerror/i.test(raw)
          ? "Connexion interrompue pendant la préparation. Gardez l’écran allumé et réessayez."
          : raw;
        setBusy(false);
        if (isAuthSessionError(err)) {
          setAuthSessionLost(true);
        }
        setStatusMsg(withStep(msg, "lecture", "erreur locale"));
      }
    },
    [beginImport],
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
