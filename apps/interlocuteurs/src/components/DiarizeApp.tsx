"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { PLAUD_FILE_ACCEPT } from "../lib/plaud-audio";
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
              {isMobile
                ? "Plaud → diarisation précise"
                : "Plaud MP3 / WAV, tour par tour"}
            </h1>
            <p className="lede">
              {isMobile
                ? "Importez un export Plaud (MP3 ou WAV) ou enregistrez au micro. Pipeline pyannote + Whisper large-v3."
                : "Glissez un export Plaud Note (MP3 / WAV). Pipeline pyannote + Whisper large-v3 — tours courts, chevauchements, voix faibles."}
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
              {isMobile ? "Export Plaud ou micro" : "Import Plaud (MP3 / WAV)"}
            </p>
            <p className="drop-hint">
              {isMobile
                ? "Choisissez un MP3 ou WAV Plaud depuis Fichiers, ou enregistrez au micro. Les exports sans type MIME (iOS) sont détectés automatiquement."
                : "Glissez-déposez un MP3 ou WAV exporté depuis Plaud Note Pro. Les fichiers .wave / sans extension / octet-stream sont acceptés s’ils sont valides."}
            </p>
            <p className="plaud-badge" role="note">
              Plaud · MP3 &amp; WAV en priorité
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
                    ? "Importer MP3 / WAV Plaud"
                    : "Choisir MP3 ou WAV Plaud"}
              </button>
              <input
                ref={inputRef}
                className="file-input"
                type="file"
                accept={PLAUD_FILE_ACCEPT}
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
