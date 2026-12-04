"use client";

import { useId, useState } from "react";
import {
  blobLooksLikeWav,
  isAcceptableAudioPick,
  snapshotPickedAudioFile,
} from "../lib/audio-file";

type Props = {
  busy: boolean;
  onAudio: (
    blob: Blob,
    meta: { source: "upload"; fileName?: string },
  ) => void | Promise<void>;
  onCancelBusy?: () => void;
};

/**
 * Step 1 only — choose the audio file.
 * Safari iOS: opacity-0 overlay input (no hidden + programmatic click).
 * Desktop: drag-and-drop onto the zone.
 * Always snapshot the File before clearing the input (Safari invalidates it).
 */
export function ImportPanel({ busy, onAudio, onCancelBusy }: Props) {
  const inputId = useId();
  const [error, setError] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  async function ingestFile(picked: File) {
    setPicking(true);
    setError(null);

    let stable: File;
    try {
      stable = await snapshotPickedAudioFile(picked);
    } catch (err) {
      setPicking(false);
      setError(
        err instanceof Error
          ? err.message
          : "Impossible de lire le fichier. Réessayez.",
      );
      return;
    }

    try {
      let wav = false;
      try {
        wav =
          /\.wa(?:v|ve)$/i.test(stable.name || "") ||
          /wav|wave/i.test(stable.type || "") ||
          (await blobLooksLikeWav(stable));
      } catch {
        wav = /\.wa(?:v|ve)$/i.test(stable.name || "");
      }

      if (!wav && !isAcceptableAudioPick(stable)) {
        setError("Choisissez un fichier audio (wav, mp3, m4a…).");
        setPicking(false);
        return;
      }

      const label = stable.name?.trim() || (wav ? "audio.wav" : "audio");
      const ensuredName =
        wav && !/\.wa(?:v|ve)$/i.test(label) ? `${label}.wav` : label;

      setFileName(ensuredName);
      await onAudio(stable, { source: "upload", fileName: ensuredName });
    } catch (err) {
      setError(
        err instanceof Error
          ? `Impossible d’ajouter l’audio : ${err.message}`
          : "Impossible d’ajouter l’audio. Réessayez.",
      );
    } finally {
      setPicking(false);
    }
  }

  async function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const picked = input.files?.[0];
    if (!picked) return;
    try {
      await ingestFile(picked);
    } finally {
      // MUST clear after snapshot inside ingestFile's copy — clear here for picker.
      input.value = "";
    }
  }

  function onDragOver(e: React.DragEvent) {
    if (busy || picking) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setDragOver(true);
  }

  function onDragLeave(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
    if (busy || picking) return;
    const picked = e.dataTransfer.files?.[0];
    if (!picked) return;
    void ingestFile(picked);
  }

  const locked = busy || picking;

  return (
    <section className="importer" aria-label="1. Choix du fichier audio">
      <p className="pipeline-step-label">1 — Choix du fichier</p>
      <div
        className={
          locked
            ? "import-file-wrap is-disabled"
            : dragOver
              ? "import-file-wrap is-dragover"
              : "import-file-wrap"
        }
        onDragEnter={onDragOver}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <input
          id={inputId}
          className="import-file-input"
          type="file"
          accept="audio/*,.wav,.wave,.mp3,.m4a,.caf,.aac,.ogg,.webm,.flac"
          disabled={locked}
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
            <span className="import-hero-label">
              {picking
                ? "Lecture du fichier…"
                : dragOver
                  ? "Déposez le fichier audio"
                  : "Choisir un fichier audio"}
            </span>
            <span className="import-hero-hint">
              WAV, mp3, m4a — clic ou glisser-déposer (ordinateur).
            </span>
          </span>
        </label>
      </div>

      {busy && onCancelBusy ? (
        <button type="button" className="ghost-btn" onClick={onCancelBusy}>
          Annuler
        </button>
      ) : null}

      {fileName ? (
        <p className="import-file" aria-live="polite">
          {picking ? "Préparation…" : "Fichier"} : {fileName}
        </p>
      ) : null}
      {error ? <p className="form-error">{error}</p> : null}
    </section>
  );
}
