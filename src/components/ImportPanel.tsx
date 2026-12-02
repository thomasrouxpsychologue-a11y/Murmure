"use client";

import { useRef, useState } from "react";

type Props = {
  busy: boolean;
  onAudio: (blob: Blob, meta: { source: "upload"; fileName?: string }) => void;
};

export function ImportPanel({ busy, onAudio }: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);

  function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (
      !file.type.startsWith("audio/") &&
      !/\.(webm|mp3|m4a|wav|ogg|opus|flac|aac)$/i.test(file.name)
    ) {
      setError("Choisissez un fichier audio (mp3, m4a, wav, ogg, webm…).");
      return;
    }
    setError(null);
    setFileName(file.name);
    onAudio(file, { source: "upload", fileName: file.name });
  }

  return (
    <section className="importer" aria-label="Import fichier audio">
      <button
        type="button"
        className="import-file-btn"
        disabled={busy}
        onClick={() => fileRef.current?.click()}
      >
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
            Export Plaud Note Pro, fichier du téléphone, mp3 / m4a / wav…
          </span>
        </span>
      </button>

      <input
        ref={fileRef}
        type="file"
        accept="audio/*,.webm,.mp3,.m4a,.wav,.ogg,.opus,.flac,.aac"
        hidden
        onChange={onFileChange}
      />

      {fileName && !busy ? (
        <p className="import-file" aria-live="polite">
          Fichier choisi : {fileName}
        </p>
      ) : null}
      {error ? <p className="form-error">{error}</p> : null}
    </section>
  );
}
