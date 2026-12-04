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
import { downloadMarkdownFile } from "../lib/diarize-md";
import { readJsonResponse } from "../lib/http-json";

type Status = {
  diarizeReady?: boolean;
  whisperReady?: boolean;
  buildId?: string;
};

export function DiarizeApp() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [title, setTitle] = useState("Diarisation");
  const [markdown, setMarkdown] = useState("");
  const [meta, setMeta] = useState<string | null>(null);
  const [apiStatus, setApiStatus] = useState<Status | null>(null);

  useEffect(() => {
    void fetch("/api/status", { cache: "no-store" })
      .then((r) => r.json())
      .then((d: Status) => setApiStatus(d))
      .catch(() => setApiStatus({ diarizeReady: false }));
  }, []);

  async function runDiarize(file: File) {
    setBusy(true);
    setStatusMsg(null);
    setMarkdown("");
    setMeta(null);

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

      setStatusMsg(
        parts.length > 1
          ? `Diarisation vocale (${parts.length} parties)…`
          : "Diarisation vocale précise…",
      );

      const form = new FormData();
      form.append("title", entryTitle);
      form.append("createdAt", new Date().toISOString());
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
        error?: string;
        turns?: number;
        segments?: number;
        method?: string;
      }>(res, "Diarisation impossible");

      if (!res.ok) {
        throw new Error(data.error || "Diarisation impossible.");
      }
      const md = data.markdown?.trim() || "";
      if (!md) throw new Error("Diarisation vide.");

      setMarkdown(md);
      setMeta(
        [
          data.turns != null ? `${data.turns} tours` : null,
          data.segments != null ? `${data.segments} segments` : null,
          data.method || null,
        ]
          .filter(Boolean)
          .join(" · "),
      );
      setStatusMsg("Diarisation prête — vous pouvez exporter le Markdown.");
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

  return (
    <div className="shell">
      <div className="atmosphere" aria-hidden />
      <main className="main">
        <section className="hero" aria-label="Interlocuteurs">
          <div className="hero-copy">
            <p className="brand">Interlocuteurs</p>
            <h1 className="headline">Qui parle, tour par tour</h1>
            <p className="lede">
              Importez un audio. Obtenez une diarisation précise par
              interlocuteur, puis exportez-la.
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

        {markdown ? (
          <section className="result" aria-label="Résultat">
            <div className="result-head">
              <h2>{title}</h2>
              <div className="cta-row">
                <button
                  type="button"
                  className="solid-btn"
                  onClick={() => downloadMarkdownFile(title || "diarisation", markdown)}
                >
                  Exporter (.md)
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
            <label className="sr-only" htmlFor="diarize-editor">
              Diarisation Markdown
            </label>
            <textarea
              id="diarize-editor"
              className="editor"
              value={markdown}
              onChange={(e) => setMarkdown(e.target.value)}
            />
            {meta ? <p className="meta">{meta}</p> : null}
          </section>
        ) : null}

        <p className="build-chip" role="status">
          {apiStatus == null
            ? "Vérification du mode…"
            : apiStatus.diarizeReady || apiStatus.whisperReady
              ? `Diarisation vocale prête · build ${apiStatus.buildId ?? "—"}`
              : "Mode démo — OPENAI_API_KEY manquante."}
        </p>
      </main>
    </div>
  );
}
