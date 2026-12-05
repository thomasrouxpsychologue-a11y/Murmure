"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { useDiarize, type Engine } from "../lib/use-diarize";
import { AudioRecorder } from "./AudioRecorder";
import { DiarizeResultPanel } from "./DiarizeResultPanel";

export type DiarizeSurface = "mobile" | "desktop";

type Props = {
  surface: DiarizeSurface;
};

export function DiarizeApp({ surface }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const d = useDiarize("precision");
  const isMobile = surface === "mobile";

  function onPick(files: FileList | null) {
    const file = files?.[0];
    if (!file) return;
    void d.runDiarize(file);
  }

  function engineField() {
    return (
      <fieldset className="engine-fieldset" disabled={d.busy}>
        <legend className={isMobile ? "engine-legend" : "sr-only"}>
          Moteur
        </legend>
        <label
          className={`engine-option${d.apiStatus?.precisionReady ? "" : " is-muted"}`}
          title={
            d.apiStatus?.precisionReady
              ? "pyannote + Whisper — précision maximale"
              : "Démarrez le sidecar (DIARIZE_PRECISION_URL, HF_TOKEN, GPU conseillé)"
          }
        >
          <input
            type="radio"
            name="engine"
            checked={d.engine === "precision"}
            onChange={() => d.setEngine("precision")}
          />
          Précision (pyannote)
        </label>
        <label
          className={`engine-option${d.apiStatus?.openaiReady ? "" : " is-muted"}`}
          title="Secours cloud uniquement"
        >
          <input
            type="radio"
            name="engine"
            checked={d.engine === "openai"}
            onChange={() => d.setEngine("openai" as Engine)}
            disabled={!d.apiStatus?.openaiReady}
          />
          Secours OpenAI
        </label>
      </fieldset>
    );
  }

  return (
    <div className={`shell shell-${surface}`}>
      <div className="atmosphere" aria-hidden />
      <main className={`main main-${surface}`}>
        <nav className="surface-nav" aria-label="Surface">
          <Link href="/" className="nav-home">
            Interlocuteurs
          </Link>
          <span className="nav-sep" aria-hidden>
            /
          </span>
          <span className="nav-current">
            {isMobile ? "Téléphone" : "Ordinateur"}
          </span>
          <Link
            href={isMobile ? "/desktop" : "/mobile"}
            className="nav-switch"
          >
            {isMobile ? "Version bureau" : "Version téléphone"}
          </Link>
        </nav>

        <section
          className={`hero hero-${surface}`}
          aria-label="Interlocuteurs"
        >
          <div className="hero-copy">
            <p className="brand">Interlocuteurs</p>
            <h1 className="headline">
              {isMobile ? "Enregistrez, puis diarisez" : "Qui parle, tour par tour"}
            </h1>
            <p className="lede">
              {isMobile
                ? "Micro ou fichier. Pipeline précision pyannote + Whisper — même backend que le bureau."
                : "Glissez un entretien. Pipeline précision pyannote + Whisper (chevauchements, tours courts, confiance)."}
            </p>
          </div>

          <div
            className={`dropzone dropzone-${surface}${dragActive ? " is-active" : ""}${d.busy ? " is-busy" : ""}`}
            onDragEnter={
              isMobile
                ? undefined
                : (e) => {
                    e.preventDefault();
                    setDragActive(true);
                  }
            }
            onDragOver={
              isMobile
                ? undefined
                : (e) => {
                    e.preventDefault();
                    setDragActive(true);
                  }
            }
            onDragLeave={isMobile ? undefined : () => setDragActive(false)}
            onDrop={
              isMobile
                ? undefined
                : (e) => {
                    e.preventDefault();
                    setDragActive(false);
                    onPick(e.dataTransfer.files);
                  }
            }
          >
            <p className="drop-title">
              {isMobile ? "Audio de séance" : "Importer un audio"}
            </p>
            <p className="drop-hint">
              {isMobile
                ? "Enregistrez au micro, ou importez un fichier (mp3, m4a, wav, webm…)."
                : "Glissez-déposez un fichier, ou choisissez-en un (mp3, m4a, wav…)."}
            </p>

            {engineField()}

            {isMobile ? (
              <AudioRecorder
                disabled={d.busy}
                onRecorded={(file) => void d.runDiarize(file, { titleHint: "Enregistrement" })}
              />
            ) : null}

            <div className="cta-row">
              <button
                type="button"
                className="solid-btn"
                disabled={d.busy}
                onClick={() => inputRef.current?.click()}
              >
                {d.busy
                  ? "Diarisation…"
                  : isMobile
                    ? "Importer un fichier"
                    : "Choisir un fichier"}
              </button>
              <input
                ref={inputRef}
                className="file-input"
                type="file"
                accept="audio/*,.mp3,.m4a,.wav,.ogg,.flac,.aac,.webm,.mp4"
                onChange={(e) => {
                  onPick(e.target.files);
                  e.target.value = "";
                }}
              />
            </div>
            {d.busy ? (
              <div className="progress-pulse" aria-hidden>
                <span />
              </div>
            ) : null}
            {d.statusMsg ? (
              <p className="status-line" role="status">
                {d.statusMsg}
              </p>
            ) : null}
            {d.engine === "precision" &&
            d.apiStatus &&
            !d.apiStatus.precisionReady ? (
              <p className="status-line status-warn" role="status">
                Sidecar précision non joignable. Lancez-le avec HF_TOKEN (et GPU
                si possible), puis rechargez.
              </p>
            ) : null}
          </div>
        </section>

        {d.result ? (
          <DiarizeResultPanel
            title={d.title}
            meta={d.meta}
            result={d.result}
            markdown={d.markdown}
            showMd={d.showMd}
            busy={d.busy}
            onRename={d.onRename}
            onToggleMd={() => d.setShowMd((v) => !v)}
            onMarkdownChange={d.setMarkdown}
            onNewAudio={() => inputRef.current?.click()}
            compact={isMobile}
          />
        ) : null}

        <p className="build-chip" role="status">
          {d.apiStatus == null
            ? "Vérification du mode…"
            : [
                d.apiStatus.precisionReady
                  ? "précision pyannote prête"
                  : "précision off",
                d.apiStatus.openaiReady ? "secours OpenAI prêt" : null,
                `build ${d.apiStatus.buildId ?? "—"}`,
              ]
                .filter(Boolean)
                .join(" · ")}
        </p>
      </main>
    </div>
  );
}
