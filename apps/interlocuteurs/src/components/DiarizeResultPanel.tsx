"use client";

import { useState } from "react";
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
import { DiarizationTimeline } from "./DiarizationTimeline";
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
  /** Compact export row for narrow screens. */
  compact?: boolean;
  surface?: "mobile" | "desktop";
};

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
  compact,
  surface,
}: Props) {
  const [handoffMsg, setHandoffMsg] = useState<string | null>(null);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [copyBusy, setCopyBusy] = useState(false);
  const [showDetails, setShowDetails] = useState(false);

  const turns = resultToTurns(result);
  const indexOf = new Map(result.speakers.map((s, i) => [s.id, i]));

  async function onCopyNarration() {
    setCopyBusy(true);
    setHandoffMsg(null);
    try {
      const text = narrationPlainText({ title, result, markdown });
      const ok = await copyTextToClipboard(text);
      setHandoffMsg(
        ok
          ? "Narration copiée — collez-la où vous voulez (étape 2 incluse)."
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
          ? "Texte envoyé pour l’étape 2 — ouverture de Murmure."
          : mode === "clipboard"
            ? "Texte copié — ouverture de Murmure (étape 2) pour import presse-papiers."
            : "Fichier JSON téléchargé — importez-le dans Murmure → Compte (étape 2).",
      );
    } catch (err) {
      setHandoffMsg(
        err instanceof Error
          ? err.message
          : "Enregistrement pour l’étape 2 impossible.",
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
              ? "Enregistrement…"
              : "Enregistrer le texte pour l’étape 2"}
          </button>
          <button
            type="button"
            className="ghost-btn"
            disabled={busy || copyBusy || !result.segments.length}
            onClick={() => void onCopyNarration()}
          >
            {copyBusy ? "Copie…" : "Copier le texte"}
          </button>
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
      {handoffMsg ? (
        <p className="status-line" role="status">
          {handoffMsg}
        </p>
      ) : null}

      <SpeakerEditor speakers={result.speakers} onRename={onRename} />

      <div className="narration" aria-label="Texte diarisé">
        {turns.length === 0 ? (
          <p className="status-line">Aucun tour de parole détecté.</p>
        ) : (
          turns.map((turn, i) => {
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
      </div>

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
