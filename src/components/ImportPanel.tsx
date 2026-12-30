"use client";

import { useId, useState } from "react";
import {
  ingestPastedText,
  ingestTextFile,
  isAcceptableTextPick,
  type IngestedText,
} from "../lib/text-ingest";

type Props = {
  busy: boolean;
  onText: (ingested: IngestedText) => void | Promise<void>;
  onCancelBusy?: () => void;
  /** Shown above the file import. */
  children?: React.ReactNode;
};

/**
 * Step 1 — import diarization / transcript text only (no audio).
 * File (.md / .txt / .json Interlocuteurs), paste, or drag-and-drop.
 */
export function ImportPanel({ busy, onText, onCancelBusy, children }: Props) {
  const inputId = useId();
  const pasteId = useId();
  const [error, setError] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [paste, setPaste] = useState("");
  const [picking, setPicking] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  async function deliver(ingested: IngestedText) {
    setFileName(ingested.sourceLabel);
    setError(null);
    await onText(ingested);
  }

  async function ingestFile(picked: File) {
    setPicking(true);
    setError(null);
    try {
      if (!isAcceptableTextPick(picked)) {
        setError(
          "Choisissez un fichier texte (.md, .txt) ou JSON Interlocuteurs — pas d’audio.",
        );
        return;
      }
      const ingested = await ingestTextFile(picked);
      await deliver(ingested);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Impossible d’importer ce fichier. Réessayez.",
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
      input.value = "";
    }
  }

  async function onPasteSubmit() {
    setPicking(true);
    setError(null);
    try {
      const ingested = ingestPastedText(paste);
      await deliver(ingested);
      setPaste("");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Collage impossible. Réessayez.",
      );
    } finally {
      setPicking(false);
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
    <section className="importer" aria-label="1. Import diarisation texte">
      <p className="pipeline-step-label">1 — Diarisation texte</p>
      {children}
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
          accept=".md,.markdown,.txt,.text,.json,text/*,application/json"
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
                d="M8 13h8M8 17h5"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <span className="import-file-copy">
            <strong>Importer une diarisation</strong>
            <span>
              Markdown, texte, ou JSON Interlocuteurs — glisser-déposer
              accepté. Pas d’audio.
            </span>
          </span>
        </label>
      </div>

      <div className="import-paste" style={{ marginTop: "0.85rem" }}>
        <label className="field" htmlFor={pasteId}>
          <span className="pipeline-step-label" style={{ marginBottom: "0.35rem" }}>
            Ou coller le texte diarisé
          </span>
          <textarea
            id={pasteId}
            className="raw-full-editor"
            rows={8}
            value={paste}
            disabled={locked}
            placeholder="### Locuteur 1&#10;&#10;…&#10;&#10;### Locuteur 2&#10;&#10;…"
            onChange={(e) => setPaste(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="solid-btn"
          disabled={locked || !paste.trim()}
          onClick={() => void onPasteSubmit()}
          style={{ marginTop: "0.6rem" }}
        >
          Utiliser ce texte →
        </button>
      </div>

      {fileName ? (
        <p className="import-file-name" aria-live="polite">
          Source : {fileName}
        </p>
      ) : null}
      {error ? (
        <p className="import-error" role="alert">
          {error}
        </p>
      ) : null}
      {busy && onCancelBusy ? (
        <button
          type="button"
          className="ghost-btn"
          onClick={onCancelBusy}
          style={{ marginTop: "0.5rem" }}
        >
          Annuler
        </button>
      ) : null}
    </section>
  );
}
