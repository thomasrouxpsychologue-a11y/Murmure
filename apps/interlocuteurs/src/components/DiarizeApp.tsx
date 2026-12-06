"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { snapshotPickedAudioFile } from "../lib/audio-file";
import { murmureAppUrl } from "../lib/murmure-link";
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
  const isMobile = surface === "mobile";
  // Phone: OpenAI-first so import/record works without a GPU sidecar.
  const d = useDiarize(isMobile ? "openai" : "precision");

  function onPick(files: FileList | null) {
    const file = files?.[0];
    if (!file) return;
    void d.runDiarize(file);
  }

  /**
   * iOS Safari invalidates `input.files[0]` as soon as `value` is cleared.
   * Byte-copy first, then clear — otherwise import flashes and diarize reads empty.
   */
  async function onFileInputChange(input: HTMLInputElement) {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const snapped = await snapshotPickedAudioFile(file);
      input.value = "";
      void d.runDiarize(snapped, { alreadySnapshotted: true });
    } catch (err) {
      input.value = "";
      d.reportError(
        err instanceof Error
          ? err.message
          : "Fichier audio vide ou illisible (Safari). Réessayez.",
      );
    }
  }

  const precisionUp = Boolean(d.apiStatus?.precisionReady);
  const openaiUp = Boolean(d.apiStatus?.openaiReady);
  const showEngineChooser = !isMobile || precisionUp;

  function engineField() {
    if (!showEngineChooser) return null;
    return (
      <fieldset className="engine-fieldset" disabled={d.busy}>
        <legend className={isMobile ? "engine-legend" : "sr-only"}>
          Moteur
        </legend>
        <label
          className={`engine-option${precisionUp ? "" : " is-muted"}`}
          title={
            precisionUp
              ? "pyannote + Whisper — précision maximale"
              : "Indisponible tant que le sidecar GPU n’est pas joignable"
          }
        >
          <input
            type="radio"
            name="engine"
            checked={d.engine === "precision"}
            onChange={() => d.setEngine("precision")}
            disabled={!precisionUp}
          />
          Précision (pyannote)
        </label>
        <label
          className={`engine-option${openaiUp ? "" : " is-muted"}`}
          title={
            precisionUp
              ? "Secours cloud"
              : "Moteur actif tant que le sidecar précision est off"
          }
        >
          <input
            type="radio"
            name="engine"
            checked={d.engine === "openai"}
            onChange={() => d.setEngine("openai" as Engine)}
            disabled={!openaiUp}
          />
          {precisionUp ? "Secours OpenAI" : "OpenAI (actif)"}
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
          <a
            href={murmureAppUrl()}
            className="nav-switch nav-sister"
            target="_blank"
            rel="noopener noreferrer"
          >
            Journal Murmure
          </a>
        </nav>

        <section
          className={`hero hero-${surface}`}
          aria-label="Interlocuteurs"
        >
          <div className="hero-copy">
            <p className="brand">Interlocuteurs</p>
            <h1 className="headline">
              {isMobile
                ? "Importer ou enregistrer"
                : "Plaud MP3 / WAV, tour par tour"}
            </h1>
            <p className="lede">
              {isMobile
                ? "Un tap : Plaud (MP3/WAV) depuis Fichiers, ou micro. Diarisation OpenAI — prêt sans GPU."
                : precisionUp
                  ? "Glissez un export Plaud Note (MP3 / WAV). Pipeline pyannote + Whisper large-v3 — tours courts, chevauchements, voix faibles."
                  : "Glissez un export Plaud Note (MP3 / WAV). OpenAI actif — pyannote dès que le sidecar GPU répond."}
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
                  void onFileInputChange(e.target);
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
            {d.apiStatus && !d.apiStatus.precisionReady && !isMobile ? (
              <div className="setup-banner" role="status">
                <p className="status-line status-warn">
                  {d.apiStatus.setupHint ||
                    (d.apiStatus.precisionConfigured
                      ? "Sidecar précision configuré mais non joignable."
                      : "Précision non configurée sur cette app cloud.")}
                </p>
                <ol className="setup-steps">
                  <li>
                    Machine GPU (RunPod, PC local, VPS) : lancer{" "}
                    <code>precision-sidecar</code> avec <code>HF_TOKEN</code> +
                    ffmpeg.
                  </li>
                  <li>
                    Exposer une URL HTTPS publique (tunnel Cloudflare / ngrok).
                  </li>
                  <li>
                    Dans Cursor Secrets, valeur de{" "}
                    <code>DIARIZE_PRECISION_URL</code> = cette URL — puis
                    recharger.
                  </li>
                </ol>
                {openaiUp ? (
                  <p className="setup-fallback">
                    En attendant, <strong>OpenAI</strong> est sélectionné
                    automatiquement.
                  </p>
                ) : null}
              </div>
            ) : null}
            {isMobile && openaiUp && !precisionUp ? (
              <p className="phone-ready" role="status">
                Prêt sur téléphone — OpenAI · pas besoin de sidecar.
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
            surface={surface}
          />
        ) : null}

        <p className="build-chip" role="status">
          {d.apiStatus == null
            ? "Vérification du mode…"
            : [
                d.apiStatus.precisionReady
                  ? "précision pyannote prête"
                  : d.apiStatus.precisionConfigured
                    ? "précision configurée · non joignable"
                    : "précision off",
                d.apiStatus.openaiReady
                  ? d.apiStatus.precisionReady
                    ? "secours OpenAI prêt"
                    : "OpenAI actif"
                  : null,
                `build ${d.apiStatus.buildId ?? "—"}`,
              ]
                .filter(Boolean)
                .join(" · ")}
        </p>
        {isMobile ? (
          <p className="install-tip">
            Astuce iPhone : Partager → <strong>Sur l’écran d’accueil</strong>{" "}
            pour ouvrir Interlocuteurs comme une app (démarre sur /mobile).
          </p>
        ) : null}
      </main>
    </div>
  );
}
