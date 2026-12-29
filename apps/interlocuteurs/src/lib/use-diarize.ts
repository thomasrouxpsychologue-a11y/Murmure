"use client";

import { useCallback, useEffect, useRef, useState } from "react";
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
import { renameSpeaker } from "./diarization-build";
import type { DiarizationResult } from "./diarization-types";
import {
  diarizePartsParallel,
  ensureGatewayParts,
  type GatewayParts,
} from "./diarize-chunks";
import { diarizationToMarkdown } from "./export-diarization";
import { GatewayError, readJsonResponse } from "./http-json";
import { withBackgroundRetries } from "./transient-network";
import { validatePlaudAudioFile } from "./plaud-audio";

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
  const [title, setTitle] = useState("Diarisation");
  const [result, setResult] = useState<DiarizationResult | null>(null);
  const [meta, setMeta] = useState<string | null>(null);
  const [apiStatus, setApiStatus] = useState<ApiStatus | null>(null);
  const [engine, setEngine] = useState<Engine>(
    lockOpenAi ? "openai" : defaultEngine,
  );
  const [engineTouched, setEngineTouched] = useState(false);
  const [speakerCount, setSpeakerCount] = useState("");
  const [vocabulary, setVocabulary] = useState("");
  const [showMd, setShowMd] = useState(false);
  const [markdown, setMarkdown] = useState("");
  const [authSessionLost, setAuthSessionLost] = useState(false);
  const pendingRetryRef = useRef<{ file: File; gateway: GatewayParts } | null>(null);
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
          await run(pending.file, { gatewayPrepared: pending.gateway });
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
      setResult(null);
      setMarkdown("");
      setMeta(null);
      setShowMd(false);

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
          throw new Error(`Fichier trop volumineux (max ${Math.round(UPLOAD_MAX_BYTES / (1024 * 1024))} Mo).`);
        }

        const picked = gateway ? file : await attachSniffedMetaToPickedFile(file);
        const entryTitle = optsRun?.titleHint || displayTitleFromFileName(picked.name) || "Diarisation";
        setTitle(entryTitle);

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
        const { result: built, markdown: md, method, precision } = await diarizePartsParallel({
          gateway,
          title: entryTitle,
          engine: effectiveEngine,
          onProgress: setStatusMsg,
          options: { speakerCount: parseSpeakerCount(speakerCount), vocabulary: parseVocabulary(vocabulary) },
          onRemaining: setRemainingMs,
        });

        pendingRetryRef.current = null;
        setAuthSessionLost(false);
        setResult(built);
        setMarkdown(md.trim() || "");
        setTitle(built.title || entryTitle);
        setMeta(
          [
            `${built.segments.length} segments`,
            parts.length > 1 ? `${parts.length} parties` : null,
            built.segments.filter((s) => s.overlap).length
              ? `${built.segments.filter((s) => s.overlap).length} chevauchements`
              : null,
            built.segments.filter((s) => s.shortTurn).length
              ? `${built.segments.filter((s) => s.shortTurn).length} tours courts`
              : null,
            method || null,
            precision ? "précision pyannote" : "OpenAI",
          ]
            .filter(Boolean)
            .join(" · "),
        );
        setStatusMsg("Narration prête — ouvrez Murmure pour le résumé.");
      } catch (err) {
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
        void wakeLock?.release().catch(() => undefined);
        setRemainingMs(null);
        setBusy(false);
      }
    },
    [engine, lockOpenAi, refreshStatus, speakerCount, vocabulary],
  );

  runDiarizeRef.current = runDiarize;

  const beginImport = useCallback((message: string) => {
    setBusy(true);
    setStatusMsg(message);
    setResult(null);
    setMarkdown("");
    setMeta(null);
    setShowMd(false);
  }, []);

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
        setBusy(false);
        if (isAuthSessionError(err)) {
          setAuthSessionLost(true);
        }
        setStatusMsg(withStep(msg, "lecture", "erreur locale"));
      }
    },
    [beginImport, runDiarize],
  );

  function onRename(speakerId: string, label: string) {
    setResult((prev) => {
      if (!prev) return prev;
      const next = renameSpeaker(prev, speakerId, label);
      setMarkdown(diarizationToMarkdown(next));
      return next;
    });
  }

  const reportError = useCallback((message: string) => {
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
    title,
    setTitle,
    result,
    meta,
    apiStatus,
    engine,
    setEngine: chooseEngine,
    speakerCount,
    setSpeakerCount,
    vocabulary,
    setVocabulary,
    showMd,
    setShowMd,
    markdown,
    setMarkdown,
    runDiarize,
    importPickedFile,
    beginImport,
    onRename,
    reportError,
    authSessionLost,
    reconnectSession,
    refreshStatus,
  };
}
