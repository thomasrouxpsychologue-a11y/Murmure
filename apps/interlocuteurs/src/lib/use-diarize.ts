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
  WHISPER_MAX_BYTES,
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
  openaiReady?: boolean;
  setupHint?: string | null;
  buildId?: string;
  primaryEngine?: string;
};

/** Prefer pyannote when up; OpenAI until the sidecar is reachable. */
export type Engine = "precision" | "openai";

export function useDiarize(defaultEngine: Engine = "precision") {
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [title, setTitle] = useState("Diarisation");
  const [result, setResult] = useState<DiarizationResult | null>(null);
  const [meta, setMeta] = useState<string | null>(null);
  const [apiStatus, setApiStatus] = useState<ApiStatus | null>(null);
  const [engine, setEngine] = useState<Engine>(defaultEngine);
  const [engineTouched, setEngineTouched] = useState(false);
  const [showMd, setShowMd] = useState(false);
  const [markdown, setMarkdown] = useState("");

  useEffect(() => {
    void fetch("/api/status", { cache: "no-store" })
      .then((r) => r.json())
      .then((d: ApiStatus) => {
        setApiStatus(d);
        if (engineTouched) return;
        if (d.precisionReady) {
          setEngine("precision");
        } else if (d.openaiReady) {
          setEngine("openai");
        }
      })
      .catch(() =>
        setApiStatus({
          diarizeReady: false,
          precisionConfigured: false,
          precisionReady: false,
        }),
      );
  }, [engineTouched]);

  const chooseEngine = useCallback((next: Engine) => {
    setEngineTouched(true);
    setEngine(next);
  }, []);

  const runDiarize = useCallback(
    async (file: File, opts?: { titleHint?: string }) => {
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

        const check = await validatePlaudAudioFile(file);
        if (!check.ok) {
          throw new Error(
            check.detail
              ? `${check.error} ${check.detail}`
              : check.error,
          );
        }

        const snapped = await snapshotPickedAudioFile(file);
        const entryTitle =
          opts?.titleHint ||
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
        // Safari + huge compressed: Web Audio decode OOMs — ask for WAV.
        if (isAppleWebKit() && compressed && snapped.size > WHISPER_MAX_BYTES) {
          throw new Error(
            `Sur Safari, les fichiers compressés de plus de ${Math.round(WHISPER_MAX_BYTES / (1024 * 1024))} Mo provoquent un plantage. Exportez en WAV 16 kHz mono, ou un MP3 plus léger.`,
          );
        }

        if (engine === "precision" && apiStatus && !apiStatus.precisionReady) {
          throw new Error(
            apiStatus.setupHint ||
              (apiStatus.precisionConfigured
                ? "Sidecar précision non joignable. Démarrez la machine GPU (HF_TOKEN, ffmpeg) puis rechargez."
                : "Précision non configurée. Ajoutez DIARIZE_PRECISION_URL (sidecar GPU public) dans les secrets Cursor, ou utilisez Secours OpenAI."),
          );
        }

        // Always cut under GATEWAY_MAX — every Plaud / micro / drop.
        setStatusMsg("Découpage en parties courtes (anti-413)…");
        let parts: File[];
        try {
          parts = await ensureGatewayParts(snapped, snapped.name);
        } catch (splitErr) {
          // Last resort: if already tiny, send as-is; else surface error.
          if (snapped.size <= GATEWAY_MAX_BYTES) {
            parts = [snapped];
          } else {
            throw splitErr instanceof Error
              ? splitErr
              : new Error("Découpage impossible.");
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
            engine,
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
          "Diarisation prête — renommez les interlocuteurs, puis exportez.",
        );
      } catch (err) {
        setStatusMsg(
          err instanceof Error ? err.message : "Diarisation impossible.",
        );
      } finally {
        setBusy(false);
      }
    },
    [apiStatus, engine],
  );

  function onRename(speakerId: string, label: string) {
    setResult((prev) => {
      if (!prev) return prev;
      const next = renameSpeaker(prev, speakerId, label);
      setMarkdown(diarizationToMarkdown(next));
      return next;
    });
  }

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
  };
}
