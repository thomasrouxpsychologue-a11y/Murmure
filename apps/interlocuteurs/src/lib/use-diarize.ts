"use client";

import { useCallback, useEffect, useState } from "react";
import {
  displayTitleFromFileName,
  isAppleWebKit,
  snapshotPickedAudioFile,
} from "./audio-file";
import {
  GATEWAY_MAX_BYTES,
  isLikelyCompressedAudio,
  UPLOAD_MAX_BYTES,
} from "./client-audio-chunk";
import { renameSpeaker } from "./diarization-build";
import type { DiarizationResult } from "./diarization-types";
import { diarizePartsParallel, ensureGatewayParts } from "./diarize-chunks";
import { diarizationToMarkdown } from "./export-diarization";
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

  useEffect(() => {
    void fetch("/api/status", { cache: "no-store", credentials: "same-origin" })
      .then(async (r) => {
        const ct = r.headers.get("content-type") || "";
        if (!r.ok || !/json/i.test(ct)) {
          throw new Error("status-not-json");
        }
        return r.json() as Promise<ApiStatus>;
      })
      .then((d: ApiStatus) => {
        setApiStatus(d);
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
      })
      .catch(() =>
        setApiStatus({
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
        }),
      );
  }, [engineTouched, defaultEngine, lockOpenAi]);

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

  const runDiarize = useCallback(
    async (
      file: File,
      optsRun?: { titleHint?: string; alreadySnapshotted?: boolean },
    ) => {
      setBusy(true);
      setStatusMsg(null);
      setResult(null);
      setMarkdown("");
      setMeta(null);
      setShowMd(false);

      try {
        if (!file.size) throw new Error("Fichier audio vide.");
        if (file.size > UPLOAD_MAX_BYTES) {
          throw new Error(
            `Fichier trop volumineux (max ~${Math.round(UPLOAD_MAX_BYTES / (1024 * 1024))} Mo).`,
          );
        }

        // Prefer a byte copy already taken before `<input value="">` (iOS Safari).
        const snapped = optsRun?.alreadySnapshotted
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
        // Safari cannot safely Web-Audio-split large compressed files.
        if (isAppleWebKit() && compressed && snapped.size > GATEWAY_MAX_BYTES) {
          throw new Error(
            `Sur Safari / iPhone, les MP3/M4A de plus de ~${Math.round(GATEWAY_MAX_BYTES / (1024 * 1024))} Mo ne peuvent pas être découpés sans plantage. Exportez en WAV 16 kHz mono depuis Plaud, ou un MP3 plus léger.`,
          );
        }

        // Desktop may select precision before secrets exist → OpenAI fallback.
        let effectiveEngine: Engine = lockOpenAi ? "openai" : engine;
        if (
          effectiveEngine === "precision" &&
          apiStatus &&
          !apiStatus.precisionReady
        ) {
          if (!apiStatus.openaiReady) {
            throw new Error(
              apiStatus.setupHint ||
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
            : "Découpage en parties courtes (anti-413)…",
        );
        let parts: File[];
        const safariSkipWebAudio =
          isAppleWebKit() &&
          compressed &&
          snapped.size <= GATEWAY_MAX_BYTES;

        if (safariSkipWebAudio) {
          parts = [snapped];
          setStatusMsg("Envoi OpenAI (Safari — sans découpage Web Audio)…");
        } else {
          try {
            parts = await ensureGatewayParts(snapped, snapped.name);
          } catch (splitErr) {
            if (snapped.size <= GATEWAY_MAX_BYTES) {
              parts = [snapped];
            } else {
              throw splitErr instanceof Error
                ? splitErr
                : new Error("Découpage impossible.");
            }
          }
        }

        for (const p of parts) {
          if (p.size > GATEWAY_MAX_BYTES) {
            throw new Error(
              `Une partie dépasse encore ~${Math.round(GATEWAY_MAX_BYTES / (1024 * 1024))} Mo. Exportez en WAV 16 kHz mono.`,
            );
          }
        }

        const { result: built, markdown: md, method, precision } =
          await diarizePartsParallel({
            parts,
            title: entryTitle,
            engine: effectiveEngine,
            onProgress: setStatusMsg,
          });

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
        setStatusMsg(
          err instanceof Error ? err.message : "Diarisation impossible.",
        );
      } finally {
        setBusy(false);
      }
    },
    [apiStatus, engine, lockOpenAi],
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
    setStatusMsg(message);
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
    onRename,
    reportError,
  };
}
