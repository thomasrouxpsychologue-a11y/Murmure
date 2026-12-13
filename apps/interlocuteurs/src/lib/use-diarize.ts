"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  apiFetch,
  AUTH_SESSION_MESSAGE,
  AuthSessionError,
  isAuthSessionError,
  rememberAuthorizeUrl,
  reopenPrivateAppSession,
} from "./api-fetch";
import {
  attachSniffedMetaToPickedFile,
  displayTitleFromFileName,
  snapshotPickedAudioFile,
} from "./audio-file";
import {
  GATEWAY_MAX_BYTES,
  isLikelyCompressedAudio,
  shouldWebkitOpaqueFastPath,
  UPLOAD_MAX_BYTES,
} from "./client-audio-chunk";
import { renameSpeaker } from "./diarization-build";
import type { DiarizationResult } from "./diarization-types";
import {
  diarizePartsParallel,
  ensureGatewayParts,
  type GatewayParts,
} from "./diarize-chunks";
import { diarizationToMarkdown } from "./export-diarization";
import { readJsonResponse } from "./http-json";
import { validatePlaudAudioFile } from "./plaud-audio";

export type ApiStatus = {
  diarizeReady?: boolean;
  whisperReady?: boolean;
  precisionConfigured?: boolean;
  precisionReady?: boolean;
  precisionUrlSet?: boolean;
  precisionTokenSet?: boolean;
  openaiReady?: boolean;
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
    alreadySnapshotted?: boolean;
    /** Opaque slices already read from picker (before iOS input clear). */
    gatewayPrepared?: GatewayParts;
  },
) => Promise<void>;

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
  const [title, setTitle] = useState("Diarisation");
  const [result, setResult] = useState<DiarizationResult | null>(null);
  const [meta, setMeta] = useState<string | null>(null);
  const [apiStatus, setApiStatus] = useState<ApiStatus | null>(null);
  const [engine, setEngine] = useState<Engine>(
    lockOpenAi ? "openai" : defaultEngine,
  );
  const [engineTouched, setEngineTouched] = useState(false);
  const [showMd, setShowMd] = useState(false);
  const [markdown, setMarkdown] = useState("");
  const [authSessionLost, setAuthSessionLost] = useState(false);
  const pendingRetryRef = useRef<File | null>(null);
  const retryingRef = useRef(false);
  const busyRef = useRef(false);
  const runDiarizeRef = useRef<RunDiarizeFn | null>(null);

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
      const r = await apiFetch("/api/status");
      const d = await readJsonResponse<ApiStatus>(r, "Statut indisponible");
      if (!r.ok) {
        throw new Error(d.setupHint || "Statut indisponible");
      }
      applyStatus(d);
      return d;
    } catch (err) {
      if (isAuthSessionError(err)) {
        if (err instanceof AuthSessionError && err.authorizeUrl) {
          rememberAuthorizeUrl(err.authorizeUrl);
        }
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
          await run(pending, { alreadySnapshotted: true });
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
      if (!optsRun?.gatewayPrepared) {
        setStatusMsg(null);
      }
      setResult(null);
      setMarkdown("");
      setMeta(null);
      setShowMd(false);

      let snapped: File | null = null;
      try {
        // Block import until /api/status returns real JSON — never trust a stale
        // "Prêt" shell after the private gate dropped cookies (HTML on POST).
        setStatusMsg("Vérification de la session Cursor…");
        const liveStatus = await refreshStatus();
        if (!liveStatus) {
          throw new Error(
            "Impossible de vérifier la session. Vérifiez la connexion, rouvrez depuis Cursor, puis réessayez.",
          );
        }
        if (lockOpenAi && !liveStatus.openaiReady) {
          throw new Error(
            liveStatus.setupHint ||
              "OPENAI_API_KEY manquante — ajoutez-la dans les secrets Cursor.",
          );
        }
        if (!lockOpenAi && !liveStatus.openaiReady && !liveStatus.precisionReady) {
          throw new Error(
            liveStatus.setupHint ||
              liveStatus.precisionSetupHint ||
              "Aucun moteur prêt (OpenAI ou précision).",
          );
        }

        if (!file.size) throw new Error("Fichier audio vide.");
        if (file.size > UPLOAD_MAX_BYTES) {
          throw new Error(
            `Fichier trop volumineux (max ~${Math.round(UPLOAD_MAX_BYTES / (1024 * 1024))} Mo).`,
          );
        }

        // Prefer a byte copy already taken before `<input value="">` (iOS Safari).
        snapped = optsRun?.alreadySnapshotted
          ? file
          : await snapshotPickedAudioFile(file);

        const check = await validatePlaudAudioFile(snapped);
        if (!check.ok) {
          throw new Error(
            check.detail
              ? `${check.error} ${check.detail}`
              : check.error,
          );
        }

        const entryTitle =
          optsRun?.titleHint ||
          displayTitleFromFileName(snapped.name) ||
          "Diarisation";
        setTitle(entryTitle);
        setStatusMsg(
          check.plaudLikely
            ? `Export Plaud détecté (${check.label}) — découpage…`
            : `${check.label} — découpage sous limite passerelle…`,
        );

        const compressed = isLikelyCompressedAudio(
          snapped.name,
          snapped.type || "",
        );

        // Desktop may select precision before secrets exist → OpenAI fallback.
        let effectiveEngine: Engine = lockOpenAi ? "openai" : engine;
        if (
          effectiveEngine === "precision" &&
          !liveStatus.precisionReady
        ) {
          if (!liveStatus.openaiReady) {
            throw new Error(
              liveStatus.setupHint ||
                "Précision non prête et OpenAI indisponible. Liez DIARIZE_PRECISION_URL + DIARIZE_PRECISION_TOKEN, ou OPENAI_API_KEY.",
            );
          }
          effectiveEngine = "openai";
          setStatusMsg(
            "Précision non prête — diarisation OpenAI (secours)…",
          );
        }

        setStatusMsg(
          effectiveEngine === "openai" && engine === "precision"
            ? "Précision non prête — découpage puis OpenAI (secours)…"
            : compressed
              ? "Audio → envoi serveur par morceaux (sans décodage Safari)…"
              : "Découpage WAV sous limite passerelle…",
        );
        // Phone/WebKit compressed: opaque slices → server ffmpeg (never WebAudio full decode).
        // Desktop compressed: WebAudio WAV slices when possible.
        let gateway: Awaited<ReturnType<typeof ensureGatewayParts>>;
        try {
          gateway =
            optsRun?.gatewayPrepared ??
            (await ensureGatewayParts(
              snapped,
              snapped.name,
              undefined,
              (p) => {
                setStatusMsg(
                  `Découpage · morceau ${p.index}/${p.total} sous limite passerelle…`,
                );
              },
            ));
        } catch (splitErr) {
          throw splitErr instanceof Error
            ? splitErr
            : new Error("Découpage impossible.");
        }
        const { parts, partStartsSec, overlapSec, method: prepMethod } =
          gateway;

        for (const p of parts) {
          if (p.size > GATEWAY_MAX_BYTES) {
            throw new Error(
              `Une partie dépasse encore ~${Math.round(GATEWAY_MAX_BYTES / 1024)} Ko (limite passerelle). Réessayez.`,
            );
          }
        }

        // Files app / backgrounding can drop the private-app cookie during split.
        setStatusMsg("Session Cursor — dernier contrôle avant envoi…");
        const beforeUpload = await refreshStatus();
        if (!beforeUpload) {
          throw new Error(
            "Connexion perdue pendant le découpage. Rouvrez depuis Cursor, puis réimportez.",
          );
        }

        const { result: built, markdown: md, method, precision } =
          await diarizePartsParallel({
            parts,
            title: entryTitle,
            engine: effectiveEngine,
            onProgress: setStatusMsg,
            partStartsSec,
            overlapSec,
            method: prepMethod,
            originalName: snapped.name,
            originalMime: snapped.type || "",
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
        setStatusMsg(
          "Narration prête — enregistrez le texte pour l’étape 2.",
        );
      } catch (err) {
        if (isAuthSessionError(err)) {
          setAuthSessionLost(true);
          if (err instanceof AuthSessionError && err.authorizeUrl) {
            rememberAuthorizeUrl(err.authorizeUrl);
          }
          if (snapped) pendingRetryRef.current = snapped;
          setStatusMsg(
            err instanceof Error
              ? err.message
              : new AuthSessionError().message,
          );
        } else {
          const raw =
            err instanceof Error ? err.message : "Diarisation impossible.";
          const msg = /failed to fetch|load failed|networkerror|TypeError/i.test(
            raw,
          )
            ? "Connexion interrompue (Safari). Gardez l’écran allumé et réimportez le fichier Plaud."
            : raw;
          setStatusMsg(msg);
        }
      } finally {
        setBusy(false);
      }
    },
    [engine, lockOpenAi, refreshStatus],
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
        if (shouldWebkitOpaqueFastPath(file)) {
          setStatusMsg(
            `iPhone : découpage sans copie complète (${formatPickSize(file.size)})…`,
          );
          const meta = await attachSniffedMetaToPickedFile(file);
          const gateway = await ensureGatewayParts(
            meta,
            meta.name,
            undefined,
            (p) => {
              setStatusMsg(
                `Découpage iPhone · morceau ${p.index}/${p.total} (sans copie complète)…`,
              );
            },
          );
          clearInput();
          await runDiarize(meta, {
            alreadySnapshotted: true,
            gatewayPrepared: gateway,
          });
          return;
        }
        setStatusMsg(
          `Copie du fichier depuis Fichiers (${formatPickSize(file.size)})…`,
        );
        const snapped = await snapshotPickedAudioFile(file);
        clearInput();
        await runDiarize(snapped, { alreadySnapshotted: true });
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
        setStatusMsg(msg);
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
    reopenPrivateAppSession("/mobile");
  }, []);

  return {
    busy,
    statusMsg,
    title,
    setTitle,
    result,
    meta,
    apiStatus,
    engine,
    setEngine: chooseEngine,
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
