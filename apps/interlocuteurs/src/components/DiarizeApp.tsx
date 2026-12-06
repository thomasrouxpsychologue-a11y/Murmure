"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { snapshotPickedAudioFile } from "../lib/audio-file";
import { MURMURE_LIVE_URL } from "../lib/murmure-link";
import { PLAUD_FILE_ACCEPT } from "../lib/plaud-audio";
import { useDiarize } from "../lib/use-diarize";
import { DiarizeResultPanel } from "./DiarizeResultPanel";

export type DiarizeSurface = "mobile" | "desktop";

type Props = {
  surface: DiarizeSurface;
};

export function DiarizeApp({ surface }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const isMobile = surface === "mobile";
  // Published path: OpenAI only (no GPU sidecar in the app package).
  const d = useDiarize("openai");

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

  const openaiUp = Boolean(d.apiStatus?.openaiReady);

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
            href={MURMURE_LIVE_URL}
            className="nav-switch nav-sister"
            target="_blank"
            rel="noopener noreferrer"
          >
            Étape 2 · Murmure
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
                ? "Import Plaud → narration"
                : "Plaud → narration pour l’étape 2"}
            </h1>
            <p className="lede">
              {isMobile
                ? "Importez un MP3 ou WAV Plaud depuis Fichiers. Diarisation OpenAI, texte seul — puis enregistrez pour l’étape 2."
                : "Glissez un export Plaud Note (MP3 / WAV). Diarisation OpenAI — narration texte seule, prête pour Murmure."}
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
            <p className="drop-title">Import Plaud (MP3 / WAV)</p>
            <p className="drop-hint">
              {isMobile
                ? "Choisissez un MP3 ou WAV exporté depuis Plaud Note. Les fichiers sans type MIME (iOS) sont détectés automatiquement."
                : "Glissez-déposez un MP3 ou WAV exporté depuis Plaud Note Pro. Les fichiers .wave / sans extension / octet-stream sont acceptés s’ils sont valides."}
            </p>
            <p className="plaud-badge" role="note">
              Étape 1 · Plaud → texte
            </p>

            <div className="cta-row">
              <button
                type="button"
                className="solid-btn"
                disabled={d.busy || !openaiUp}
                onClick={() => inputRef.current?.click()}
              >
                {d.busy
                  ? "Diarisation…"
                  : !openaiUp
                    ? "OpenAI indisponible"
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
            {d.apiStatus && !openaiUp ? (
              <p className="status-line status-warn" role="status">
                {d.apiStatus.setupHint ||
                  "OPENAI_API_KEY manquante — ajoutez-la dans les secrets Cursor."}
              </p>
            ) : null}
            {isMobile && openaiUp ? (
              <p className="phone-ready" role="status">
                Prêt sur téléphone — OpenAI · import Plaud.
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
                d.apiStatus.openaiReady ? "OpenAI actif" : "OpenAI off",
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
