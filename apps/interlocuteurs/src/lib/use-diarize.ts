"use client";

import { useCallback, useEffect, useState } from "react";
import {
  displayTitleFromFileName,
  isAppleWebKit,
  materializeAudioFile,
  snapshotPickedAudioFile,
} from "./audio-file";
import {
  isLikelyCompressedAudio,
  prepareClientWhisperParts,
  shouldClientSplit,
  UPLOAD_MAX_BYTES,
  WHISPER_MAX_BYTES,
} from "./client-audio-chunk";
import { renameSpeaker } from "./diarization-build";
import type { DiarizationResult } from "./diarization-types";
import { diarizationToMarkdown } from "./export-diarization";
import { readJsonResponse } from "./http-json";
import { validatePlaudAudioFile } from "./plaud-audio";

export type ApiStatus = {
  diarizeReady?: boolean;
  whisperReady?: boolean;
  precisionReady?: boolean;
  openaiReady?: boolean;
  buildId?: string;
  primaryEngine?: string;
};

/** Primary = pyannote sidecar; openai is explicit fallback only. */
export type Engine = "precision" | "openai";

export function useDiarize(defaultEngine: Engine = "precision") {
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [title, setTitle] = useState("Diarisation");
  const [result, setResult] = useState<DiarizationResult | null>(null);
  const [meta, setMeta] = useState<string | null>(null);
  const [apiStatus, setApiStatus] = useState<ApiStatus | null>(null);
  const [engine, setEngine] = useState<Engine>(defaultEngine);
  const [showMd, setShowMd] = useState(false);
  const [markdown, setMarkdown] = useState("");

  useEffect(() => {
    void fetch("/api/status", { cache: "no-store" })
      .then((r) => r.json())
      .then((d: ApiStatus) => {
        setApiStatus(d);
        // Keep precision as primary; only auto-switch UI if precision is down
        // and the user has not already chosen openai.
        if (!d.precisionReady && d.openaiReady) {
          // leave engine as-is; surfaces warn when precision is required
        }
      })
      .catch(() => setApiStatus({ diarizeReady: false, precisionReady: false }));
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
            ? `Export Plaud détecté (${check.label}) — préparation…`
            : `${check.label} — ${check.tip}`,
        );

        const compressed = isLikelyCompressedAudio(
          snapped.name,
          snapped.type || "",
        );
        if (isAppleWebKit() && compressed && snapped.size > WHISPER_MAX_BYTES) {
          throw new Error(
            `Sur Safari, les fichiers compressés de plus de ${Math.round(WHISPER_MAX_BYTES / (1024 * 1024))} Mo provoquent un plantage. Exportez en WAV ou un MP3 plus léger.`,
          );
        }

        if (engine === "precision" && apiStatus && !apiStatus.precisionReady) {
          throw new Error(
            "Pipeline précision indisponible. Démarrez le sidecar pyannote (DIARIZE_PRECISION_URL + HF_TOKEN / GPU) — voir la doc.",
          );
        }

        setStatusMsg("Préparation de l’audio…");
        let parts: File[] = [];
        const split = await shouldClientSplit(snapped);
        if (split && !(isAppleWebKit() && compressed)) {
          const prepared = await prepareClientWhisperParts(
            snapped,
            snapped.name,
          );
          parts = prepared.parts;
        } else {
          parts = [await materializeAudioFile(snapped, snapped.name)];
        }

        for (const p of parts) {
          if (p.size > WHISPER_MAX_BYTES) {
            throw new Error(
              "Une partie dépasse la limite (25 Mo). Réessayez en WAV découpé.",
            );
          }
        }

        const engineLabel =
          engine === "precision"
            ? "pyannote + Whisper (précision)"
            : "OpenAI (secours)";
        setStatusMsg(
          parts.length > 1
            ? `Diarisation (${parts.length} parties, ${engineLabel})…`
            : `Diarisation précise (${engineLabel})…`,
        );

        const form = new FormData();
        form.append("title", entryTitle);
        form.append("createdAt", new Date().toISOString());
        form.append("engine", engine);
        for (const p of parts) {
          form.append("audio", p, p.name || "audio.wav");
        }

        const res = await fetch("/api/diarize-audio", {
          method: "POST",
          body: form,
          cache: "no-store",
        });
        const data = await readJsonResponse<{
          markdown?: string;
          result?: DiarizationResult;
          error?: string;
          turns?: number;
          segments?: number;
          overlaps?: number;
          shortTurns?: number;
          method?: string;
          precision?: boolean;
        }>(res, "Diarisation impossible");

        if (!res.ok) {
          throw new Error(data.error || "Diarisation impossible.");
        }
        if (!data.result?.segments?.length) {
          throw new Error("Diarisation vide.");
        }

        setResult(data.result);
        setMarkdown(data.markdown?.trim() || "");
        setTitle(data.result.title || entryTitle);
        setMeta(
          [
            data.turns != null ? `${data.turns} tours` : null,
            data.segments != null ? `${data.segments} segments` : null,
            data.overlaps ? `${data.overlaps} chevauchements` : null,
            data.shortTurns ? `${data.shortTurns} tours courts` : null,
            data.method || null,
            data.precision ? "précision pyannote" : "secours OpenAI",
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
    setEngine,
    showMd,
    setShowMd,
    markdown,
    setMarkdown,
    runDiarize,
    onRename,
  };
}
