"use client";

import { useEffect, useRef, useState } from "react";
import {
  displayTitleFromFileName,
  isAcceptableAudioPick,
  isAppleWebKit,
  materializeAudioFile,
  snapshotPickedAudioFile,
} from "../lib/audio-file";
import {
  isLikelyCompressedAudio,
  prepareClientWhisperParts,
  shouldClientSplit,
  UPLOAD_MAX_BYTES,
  WHISPER_MAX_BYTES,
} from "../lib/client-audio-chunk";
import { renameSpeaker } from "../lib/diarization-build";
import type { DiarizationResult } from "../lib/diarization-types";
import {
  diarizationToMarkdown,
  downloadDiarizationJson,
  downloadDiarizationMarkdown,
  downloadDiarizationSrt,
} from "../lib/export-diarization";
import { readJsonResponse } from "../lib/http-json";
import { DiarizationTimeline } from "./DiarizationTimeline";
import { SpeakerEditor } from "./SpeakerEditor";

type Status = {
  diarizeReady?: boolean;
  whisperReady?: boolean;
  precisionReady?: boolean;
  buildId?: string;
};

type Engine = "auto" | "openai" | "precision";

export function DiarizeApp() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [title, setTitle] = useState("Diarisation");
  const [result, setResult] = useState<DiarizationResult | null>(null);
  const [meta, setMeta] = useState<string | null>(null);
  const [apiStatus, setApiStatus] = useState<Status | null>(null);
  const [engine, setEngine] = useState<Engine>("auto");
  const [showMd, setShowMd] = useState(false);
  const [markdown, setMarkdown] = useState("");

  useEffect(() => {
    void fetch("/api/status", { cache: "no-store" })
      .then((r) => r.json())
      .then((d: Status) => setApiStatus(d))
      .catch(() => setApiStatus({ diarizeReady: false }));
  }, []);

  async function runDiarize(file: File) {
    setBusy(true);
    setStatusMsg(null);
    setResult(null);
    setMarkdown("");
    setMeta(null);
    setShowMd(false);

    try {
      if (!file.size) {
        throw new Error("Fichier audio vide.");
      }
      if (file.size > UPLOAD_MAX_BYTES) {
        throw new Error(
          `Fichier trop volumineux (max ~${Math.round(UPLOAD_MAX_BYTES / (1024 * 1024))} Mo).`,
        );
      }
      if (!isAcceptableAudioPick(file)) {
        throw new Error("Choisissez un fichier audio (mp3, m4a, wav…).");
      }

      const snapped = await snapshotPickedAudioFile(file);
      const entryTitle =
        displayTitleFromFileName(snapped.name) || "Diarisation";
      setTitle(entryTitle);

      const compressed = isLikelyCompressedAudio(
        snapped.name,
        snapped.type || "",
      );
      if (isAppleWebKit() && compressed && snapped.size > WHISPER_MAX_BYTES) {
        throw new Error(
          `Sur Safari, les fichiers compressés de plus de ${Math.round(WHISPER_MAX_BYTES / (1024 * 1024))} Mo provoquent un plantage. Exportez en WAV ou un MP3 plus léger.`,
        );
      }

      setStatusMsg("Préparation de l’audio…");
      let parts: File[] = [];
      const split = await shouldClientSplit(snapped);
      if (split && !(isAppleWebKit() && compressed)) {
        const prepared = await prepareClientWhisperParts(snapped, snapped.name);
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
          ? "pipeline précision (pyannote)"
          : engine === "openai"
            ? "OpenAI diarize"
            : "moteur auto";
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
          data.precision ? "précision locale" : null,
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
  }

  function onPick(files: FileList | null) {
    const file = files?.[0];
    if (!file) return;
    void runDiarize(file);
  }

  function onRename(speakerId: string, label: string) {
    setResult((prev) => {
      if (!prev) return prev;
      const next = renameSpeaker(prev, speakerId, label);
      setMarkdown(diarizationToMarkdown(next));
      return next;
    });
  }

  return (
    <div className="shell">
      <div className="atmosphere" aria-hidden />
      <main className="main">
        <section className="hero" aria-label="Interlocuteurs">
          <div className="hero-copy">
            <p className="brand">Interlocuteurs</p>
            <h1 className="headline">Qui parle, tour par tour</h1>
            <p className="lede">
              Importez un entretien ou une séance. Obtenez une diarisation
              précise (chevauchements, tours courts, confiance), renommez les
              locuteurs, exportez JSON / SRT / Markdown.
            </p>
          </div>

          <div
            className={`dropzone${dragActive ? " is-active" : ""}${busy ? " is-busy" : ""}`}
            onDragEnter={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragActive(false);
              onPick(e.dataTransfer.files);
            }}
          >
            <p className="drop-title">Importer un audio</p>
            <p className="drop-hint">
              Glissez-déposez un fichier, ou choisissez-en un (mp3, m4a, wav…).
              Pas de micro, pas de journal.
            </p>

            <fieldset className="engine-fieldset" disabled={busy}>
              <legend className="sr-only">Moteur de diarisation</legend>
              <label className="engine-option">
                <input
                  type="radio"
                  name="engine"
                  checked={engine === "auto"}
                  onChange={() => setEngine("auto")}
                />
                Auto
              </label>
              <label className="engine-option">
                <input
                  type="radio"
                  name="engine"
                  checked={engine === "openai"}
                  onChange={() => setEngine("openai")}
                />
                OpenAI
              </label>
              <label
                className={`engine-option${apiStatus?.precisionReady ? "" : " is-muted"}`}
                title={
                  apiStatus?.precisionReady
                    ? "pyannote + Whisper (sidecar local)"
                    : "Démarrez le sidecar précision (DIARIZE_PRECISION_URL)"
                }
              >
                <input
                  type="radio"
                  name="engine"
                  checked={engine === "precision"}
                  onChange={() => setEngine("precision")}
                  disabled={!apiStatus?.precisionReady}
                />
                Précision locale
              </label>
            </fieldset>

            <div className="cta-row">
              <button
                type="button"
                className="solid-btn"
                disabled={busy}
                onClick={() => inputRef.current?.click()}
              >
                {busy ? "Diarisation…" : "Choisir un fichier"}
              </button>
              <input
                ref={inputRef}
                className="file-input"
                type="file"
                accept="audio/*,.mp3,.m4a,.wav,.ogg,.flac,.aac,.webm"
                onChange={(e) => {
                  onPick(e.target.files);
                  e.target.value = "";
                }}
              />
            </div>
            {busy ? (
              <div className="progress-pulse" aria-hidden>
                <span />
              </div>
            ) : null}
            {statusMsg ? (
              <p className="status-line" role="status">
                {statusMsg}
              </p>
            ) : null}
          </div>
        </section>

        {result ? (
          <section className="result" aria-label="Résultat">
            <div className="result-head">
              <div>
                <h2>{title}</h2>
                {meta ? <p className="meta">{meta}</p> : null}
              </div>
              <div className="cta-row">
                <button
                  type="button"
                  className="solid-btn"
                  onClick={() => downloadDiarizationJson(result)}
                >
                  JSON
                </button>
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => downloadDiarizationSrt(result)}
                >
                  SRT
                </button>
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => downloadDiarizationMarkdown(result)}
                >
                  Markdown
                </button>
                <button
                  type="button"
                  className="ghost-btn"
                  disabled={busy}
                  onClick={() => inputRef.current?.click()}
                >
                  Nouvel audio
                </button>
              </div>
            </div>

            <SpeakerEditor speakers={result.speakers} onRename={onRename} />
            <DiarizationTimeline result={result} />

            <div className="md-toggle-row">
              <button
                type="button"
                className="ghost-btn"
                onClick={() => setShowMd((v) => !v)}
              >
                {showMd ? "Masquer le Markdown" : "Voir / éditer le Markdown"}
              </button>
            </div>
            {showMd ? (
              <>
                <label className="sr-only" htmlFor="diarize-editor">
                  Diarisation Markdown
                </label>
                <textarea
                  id="diarize-editor"
                  className="editor"
                  value={markdown}
                  onChange={(e) => setMarkdown(e.target.value)}
                />
              </>
            ) : null}
          </section>
        ) : null}

        <p className="build-chip" role="status">
          {apiStatus == null
            ? "Vérification du mode…"
            : [
                apiStatus.diarizeReady || apiStatus.whisperReady
                  ? "OpenAI prêt"
                  : "OpenAI non configuré",
                apiStatus.precisionReady
                  ? "précision locale prête"
                  : "précision locale off",
                `build ${apiStatus.buildId ?? "—"}`,
              ].join(" · ")}
        </p>
      </main>
    </div>
  );
}
