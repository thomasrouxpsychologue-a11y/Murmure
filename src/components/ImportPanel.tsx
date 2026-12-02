"use client";

import { useRef, useState } from "react";
import { blobLooksLikeWav, isAcceptableAudioPick } from "../lib/audio-file";
import {
  DEFAULT_REPORT_KIND,
  type ReportKind,
} from "../lib/report-templates";
import { ReportKindPicker } from "./ReportKindPicker";

type Props = {
  busy: boolean;
  reportKind: ReportKind;
  onReportKindChange: (kind: ReportKind) => void;
  onAudio: (blob: Blob, meta: { source: "upload"; fileName?: string }) => void;
};

export function ImportPanel({
  busy,
  reportKind,
  onReportKindChange,
  onAudio,
}: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);

  async function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    // WAV always welcome — including iOS picks with empty MIME / no extension.
    const wav =
      /\.wa(?:v|ve)$/i.test(file.name || "") ||
      /wav|wave/i.test(file.type || "") ||
      (await blobLooksLikeWav(file));

    if (!wav && !isAcceptableAudioPick(file)) {
      setError("Choisissez un fichier audio (wav, mp3, m4a, ogg, webm…).");
      return;
    }

    const label =
      file.name?.trim() ||
      (wav ? "audio.wav" : "audio");
    const ensuredName =
      wav && !/\.wa(?:v|ve)$/i.test(label) ? `${label}.wav` : label;

    setError(null);
    setFileName(ensuredName);
    onAudio(file, { source: "upload", fileName: ensuredName });
  }

  return (
    <section className="importer" aria-label="Import fichier audio">
      <ReportKindPicker
        value={reportKind || DEFAULT_REPORT_KIND}
        onChange={onReportKindChange}
        disabled={busy}
        legend="Plan pour ChatGPT (après le texte brut)"
      />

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
            WAV, mp3, m4a. ≤25 Mo d’un coup ; au-delà ~8 Mo. Reprise auto en fond.
          </span>
        </span>
      </button>

      {/* WAV MIMEs first: iOS « audio/* » alone often hides .wav in Fichiers. */}
      <input
        ref={fileRef}
        type="file"
        accept="audio/wav,audio/x-wav,audio/wave,.wav,.wave,audio/mpeg,audio/mp4,audio/x-m4a,audio/*,.mp3,.m4a,.ogg,.opus,.webm,.flac,.aac,.caf,.aiff,.aif,.amr"
        hidden
        onChange={(ev) => {
          void onFileChange(ev);
        }}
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
