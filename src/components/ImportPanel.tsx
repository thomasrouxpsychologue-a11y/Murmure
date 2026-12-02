"use client";

import { useId, useState } from "react";
import { blobLooksLikeWav, isAcceptableAudioPick } from "../lib/audio-file";

type Props = {
  busy: boolean;
  onAudio: (blob: Blob, meta: { source: "upload"; fileName?: string }) => void;
  onCancelBusy?: () => void;
};

/**
 * Step 1 only — choose the audio file.
 * Safari iOS: opacity-0 overlay input (no hidden + programmatic click).
 */
export function ImportPanel({ busy, onAudio, onCancelBusy }: Props) {
  const inputId = useId();
  const [error, setError] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);

  async function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const file = input.files?.[0];
    try {
      if (!file) return;

      let wav = false;
      try {
        wav =
          /\.wa(?:v|ve)$/i.test(file.name || "") ||
          /wav|wave/i.test(file.type || "") ||
          (await blobLooksLikeWav(file));
      } catch {
        wav = /\.wa(?:v|ve)$/i.test(file.name || "");
      }

      if (!wav && !isAcceptableAudioPick(file)) {
        setError("Choisissez un fichier audio (wav, mp3, m4a…).");
        return;
      }

      const label = file.name?.trim() || (wav ? "audio.wav" : "audio");
      const ensuredName =
        wav && !/\.wa(?:v|ve)$/i.test(label) ? `${label}.wav` : label;

      setError(null);
      setFileName(ensuredName);
      onAudio(file, { source: "upload", fileName: ensuredName });
    } catch (err) {
      setError(
        err instanceof Error
          ? `Impossible d’ajouter l’audio : ${err.message}`
          : "Impossible d’ajouter l’audio. Réessayez.",
      );
    } finally {
      input.value = "";
    }
  }

  return (
    <section className="importer" aria-label="1. Choix du fichier audio">
      <p className="pipeline-step-label">1 — Choix du fichier</p>
      <div className={busy ? "import-file-wrap is-disabled" : "import-file-wrap"}>
        <input
          id={inputId}
          className="import-file-input"
          type="file"
          accept="audio/*,.wav,.wave,.mp3,.m4a,.caf,.aac,.ogg,.webm,.flac"
          disabled={busy}
          onChange={(ev) => {
            void onFileChange(ev);
          }}
        />
        <label htmlFor={inputId} className="import-file-btn">
          <span className="import-file-icon" aria-hidden>
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
              <path
                d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinejoin="round"
              />
              <path
                d="M14 3v5h5"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinejoin="round"
              />
              <path
                d="M12 18v-6m0 0 2.5 2.5M12 12l-2.5 2.5"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <span className="import-file-copy">
            <span className="import-hero-label">Choisir un fichier audio</span>
            <span className="import-hero-hint">
              WAV, mp3, m4a (Plaud / iPhone). Étape 1 du fil Murmure.
            </span>
          </span>
        </label>
      </div>

      {busy && onCancelBusy ? (
        <button type="button" className="ghost-btn" onClick={onCancelBusy}>
          Annuler
        </button>
      ) : null}

      {fileName && !busy ? (
        <p className="import-file" aria-live="polite">
          Fichier : {fileName}
        </p>
      ) : null}
      {error ? <p className="form-error">{error}</p> : null}
    </section>
  );
}
