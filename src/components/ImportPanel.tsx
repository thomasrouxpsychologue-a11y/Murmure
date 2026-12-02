"use client";

import { useId, useState } from "react";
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
  /** Optional: abandon a stuck resume so the user can pick a new file. */
  onCancelBusy?: () => void;
};

/**
 * Safari iOS: never use the `hidden` attribute + programmatic .click() —
 * the picker often never opens. Overlay a real opacity-0 <input type="file">
 * on the control so the tap hits the input directly.
 */
export function ImportPanel({
  busy,
  reportKind,
  onReportKindChange,
  onAudio,
  onCancelBusy,
}: Props) {
  const inputId = useId();
  const [error, setError] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);

  async function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const file = input.files?.[0];
    // Reset after reading so the same file can be re-picked on iOS.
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
        setError("Choisissez un fichier audio (wav, mp3, m4a, ogg, webm…).");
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
    <section className="importer" aria-label="Import fichier audio">
      <ReportKindPicker
        value={reportKind || DEFAULT_REPORT_KIND}
        onChange={onReportKindChange}
        disabled={busy}
        legend="Plan pour ChatGPT (après le texte brut)"
      />

      <div
        className={
          busy ? "import-file-wrap is-disabled" : "import-file-wrap"
        }
      >
        {/*
          Keep accept short — Safari iOS can ignore / break on huge lists.
          WAV + common phone formats; audio/* as catch-all.
        */}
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
              WAV, mp3, m4a (Plaud / iPhone). Touchez ici pour ajouter.
            </span>
          </span>
        </label>
      </div>

      {busy && onCancelBusy ? (
        <button type="button" className="ghost-btn" onClick={onCancelBusy}>
          Annuler et choisir un autre fichier
        </button>
      ) : null}

      {fileName && !busy ? (
        <p className="import-file" aria-live="polite">
          Fichier choisi : {fileName}
        </p>
      ) : null}
      {error ? <p className="form-error">{error}</p> : null}
    </section>
  );
}
