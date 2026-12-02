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
    if (!file.type.startsWith("audio/") && !/\.(webm|mp3|m4a|wav|ogg|opus|flac|aac)$/i.test(file.name)) {
      setError("Choisissez un fichier audio (mp3, m4a, wav, ogg, webm…).");
      return;
    }
    setError(null);
    setFileName(file.name);
    onAudio(file, { source: "upload", fileName: file.name });
  }

  return (
    <section className="importer" aria-label="Import audio">
      <button
        type="button"
        className="import-hero-btn"
        disabled={busy}
        onClick={() => fileRef.current?.click()}
      >
        <span className="import-hero-label">Importer un audio</span>
        <span className="import-hero-hint">Plaud, téléphone, tout fichier audio</span>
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
          Dernier fichier : {fileName}
        </p>
      ) : null}
      {error ? <p className="form-error">{error}</p> : null}
    </section>
  );
}
