"use client";

import { useMemo, useState } from "react";
import { SESSION_AUDIO_SECONDS } from "../lib/audio-limits";
import { resultToTurns } from "../lib/diarization-build";
import type { DiarizationResult } from "../lib/diarization-types";
import {
  downloadDiarizationJson,
  downloadDiarizationMarkdown,
  downloadDiarizationSrt,
} from "../lib/export-diarization";
import {
  buildMurmureHandoff,
  copyTextToClipboard,
  narrationPlainText,
  sendToMurmureJournal,
} from "../lib/murmure-link";
import type { SaveState } from "../lib/use-history";
import { PLAUD_FILE_ACCEPT } from "../lib/plaud-audio";
import { DiarizationTimeline } from "./DiarizationTimeline";
import { SessionAudioParts, type PartResume } from "./SessionAudioParts";
import { SpeakerEditor, speakerColor } from "./SpeakerEditor";

type Props = {
  title: string;
  meta: string | null;
  result: DiarizationResult;
  markdown: string;
  showMd: boolean;
  busy: boolean;
  onRename: (speakerId: string, label: string) => void;
  onToggleMd: () => void;
  onMarkdownChange: (value: string) => void;
  onNewAudio: () => void;
  onRedoAnalysis?: () => void;
  redoNeedsFile?: boolean;
  onRedoFile?: (file: File) => void;
  /** Compact export row for narrow screens. */
  compact?: boolean;
  /** Put the transcript above the speaker names. */
  transcriptFirst?: boolean;
  surface?: "mobile" | "desktop";
  saveState?: SaveState;
  saveError?: string | null;
  onRetrySave?: () => void;
  historyId?: string | null;
  onResumePart?: (resume: PartResume) => void;
};

/** Turns of a recording of many hours shown at a time. */
const TURNS_PAGE = 300;

export function DiarizeResultPanel({
  title,
  meta,
  result,
  markdown,
  showMd,
  busy,
  onRename,
  onToggleMd,
  onMarkdownChange,
  onNewAudio,
  onRedoAnalysis,
  redoNeedsFile,
  onRedoFile,
  compact,
  transcriptFirst,
  surface,
  saveState,
  saveError,
  onRetrySave,
  historyId = null,
  onResumePart,
}: Props) {
  const [handoffMsg, setHandoffMsg] = useState<string | null>(null);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [copyBusy, setCopyBusy] = useState(false);
  const [showDetails, setShowDetails] = useState(false);

  const [shown, setShown] = useState({ of: "", count: TURNS_PAGE });

  const turns = useMemo(() => resultToTurns(result), [result]);
  const paged = result.durationSec > SESSION_AUDIO_SECONDS;
  const count = !paged ? turns.length : shown.of === result.createdAt ? shown.count : TURNS_PAGE;
  const spokenIds = new Set(result.segments.filter((seg) => seg.text.trim()).map((seg) => seg.speakerId));
  const speakers = result.speakers.filter((speaker) => spokenIds.has(speaker.id));
  const indexOf = new Map(speakers.map((s, i) => [s.id, i]));

  async function onCopyNarration() {
    setCopyBusy(true);
    setHandoffMsg(null);
    try {
      const text = narrationPlainText({ title, result, markdown });
      const ok = await copyTextToClipboard(text);
      setHandoffMsg(
        ok
          ? "Narration copiée — collez-la dans Murmure pour le résumé, ou ailleurs."
          : "Copie impossible sur ce navigateur. Utilisez « Éditer le Markdown » puis sélectionnez le texte.",
      );
    } finally {
      setCopyBusy(false);
    }
  }

  async function onSaveForStep2() {
    setHandoffBusy(true);
    setHandoffMsg(null);
    try {
      const payload = buildMurmureHandoff({
        title,
        result,
        markdown,
        surface,
      });
      const mode = await sendToMurmureJournal(payload);
      setHandoffMsg(
        mode === "posted"
          ? "Narration envoyée — ouverture de Murmure (résumé)."
          : mode === "clipboard"
            ? "Narration copiée — ouverture de Murmure pour coller et résumer."
            : "Fichier JSON téléchargé — importez-le dans Murmure → Compte.",
      );
    } catch (err) {
      setHandoffMsg(
        err instanceof Error
          ? err.message
          : "Envoi vers Murmure impossible.",
      );
    } finally {
      setHandoffBusy(false);
    }
  }

  return (
    <section className="result" aria-label="Narration">
      <div className="result-head">
        <div>
          <p className="result-kicker">Narration diarisée</p>
          <h2>{title}</h2>
          {meta ? <p className="meta">{meta}</p> : null}
        </div>
        <div className={`cta-row${compact ? " cta-row-compact" : ""}`}>
          <button
            type="button"
            className="solid-btn"
            disabled={busy || handoffBusy || !result.segments.length}
            onClick={() => void onSaveForStep2()}
          >
            {handoffBusy
              ? "Ouverture…"
              : "Ouvrir Murmure · résumé"}
          </button>
          <button
            type="button"
            className="ghost-btn"
            disabled={busy || copyBusy || !result.segments.length}
            onClick={() => void onCopyNarration()}
          >
            {copyBusy ? "Copie…" : "Copier le texte"}
          </button>
          {onRedoAnalysis ? (
            <button
              type="button"
              className="solid-btn"
              data-testid="redo-analysis"
              disabled={busy}
              onClick={onRedoAnalysis}
            >
              Refaire la diarisation
            </button>
          ) : null}
          <button
            type="button"
            className="ghost-btn"
            disabled={busy}
            onClick={onNewAudio}
          >
            Nouvel import Plaud
          </button>
        </div>
      </div>
      {saveState === "saving" || saveState === "saved" ? (
        <p className="save-state" role="status">
          {saveState === "saving" ? "Enregistrement dans l’historique…" : "Enregistré dans l’historique."}
        </p>
      ) : null}
      {saveState === "error" ? (
        <div className="save-state save-state-error" role="alert">
          <span>{saveError || "Enregistrement dans l’historique impossible."}</span>
          <button type="button" className="ghost-btn" onClick={onRetrySave}>
            Réessayer l’enregistrement
          </button>
        </div>
      ) : null}
      {handoffMsg ? (
        <p className="status-line" role="status">
          {handoffMsg}
        </p>
      ) : null}
      {redoNeedsFile && onRedoFile ? (
        <label className="ghost-btn session-file">
          Choisir l’enregistrement pour refaire la diarisation
          <input
            type="file"
            accept={PLAUD_FILE_ACCEPT}
            disabled={busy}
            data-testid="redo-analysis-file"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onRedoFile(file);
              e.target.value = "";
            }}
          />
        </label>
      ) : null}

      {onResumePart ? (
        <SessionAudioParts historyId={historyId} result={result} busy={busy} onResume={onResumePart} />
      ) : null}

      {transcriptFirst ? null : <SpeakerEditor speakers={speakers} people={result.people} onRename={onRename} />}

      <div className="narration" aria-label="Texte diarisé">
        {turns.length === 0 ? (
          <p className="status-line">Aucun tour de parole détecté.</p>
        ) : (
          (paged ? turns.slice(0, count) : turns).map((turn, i) => {
            const idx = indexOf.get(turn.speakerId) ?? i;
            return (
              <article key={`turn-${i}`} className="narration-turn">
                <h3
                  className="narration-speaker"
                  style={{ color: speakerColor(idx) }}
                >
                  {turn.speaker}
                </h3>
                <p className="narration-text">{turn.text}</p>
              </article>
            );
          })
        )}
        {count < turns.length ? (
          <div className="cta-row">
            <button type="button" className="ghost-btn" onClick={() => setShown({ of: result.createdAt, count: count + TURNS_PAGE })}>
              Afficher la suite ({turns.length - count} tours restants)
            </button>
            <button type="button" className="ghost-btn" onClick={() => setShown({ of: result.createdAt, count: turns.length })}>
              Tout afficher
            </button>
          </div>
        ) : null}
      </div>

      {transcriptFirst ? <SpeakerEditor speakers={speakers} people={result.people} onRename={onRename} /> : null}

      <div className="md-toggle-row result-secondary">
        <button
          type="button"
          className="ghost-btn"
          onClick={() => setShowDetails((v) => !v)}
        >
          {showDetails ? "Masquer les détails" : "Détails (frise, exports)"}
        </button>
        <button type="button" className="ghost-btn" onClick={onToggleMd}>
          {showMd ? "Masquer le Markdown" : "Éditer le Markdown"}
        </button>
      </div>

      {showDetails ? (
        <div className="result-details">
          <div className={`cta-row${compact ? " cta-row-compact" : ""}`}>
            <button
              type="button"
              className="ghost-btn"
              onClick={() => downloadDiarizationJson(result)}
            >
              JSON
            </button>
            <button
              type="button"
              className="ghost-btn"
              onClick={() => downloadDiarizationSrt(result)}
            >
              SRT
            </button>
            <button
              type="button"
              className="ghost-btn"
              onClick={() => downloadDiarizationMarkdown(result)}
            >
              Markdown
            </button>
          </div>
          <DiarizationTimeline result={result} />
        </div>
      ) : null}

      {showMd ? (
        <>
          <label className="sr-only" htmlFor="diarize-editor">
            Narration Markdown
          </label>
          <textarea
            id="diarize-editor"
            className="editor"
            value={markdown}
            onChange={(e) => onMarkdownChange(e.target.value)}
          />
        </>
      ) : null}
    </section>
  );
}
