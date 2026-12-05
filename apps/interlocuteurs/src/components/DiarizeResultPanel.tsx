"use client";

import { useState } from "react";
import type { DiarizationResult } from "../lib/diarization-types";
import {
  downloadDiarizationJson,
  downloadDiarizationMarkdown,
  downloadDiarizationSrt,
} from "../lib/export-diarization";
import {
  buildMurmureHandoff,
  sendToMurmureJournal,
} from "../lib/murmure-link";
import { DiarizationTimeline } from "./DiarizationTimeline";
import { SpeakerEditor } from "./SpeakerEditor";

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

  async function onSaveToMurmure() {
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
          ? "Ouverture de Murmure — la note est envoyée au journal."
          : mode === "clipboard"
            ? "Contenu copié — Murmure va importer depuis le presse-papiers."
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
    <section className="result" aria-label="Résultat">
      <div className="result-head">
        <div>
          <h2>{title}</h2>
          {meta ? <p className="meta">{meta}</p> : null}
        </div>
        <div className={`cta-row${compact ? " cta-row-compact" : ""}`}>
          <button
            type="button"
            className="solid-btn"
            disabled={busy || handoffBusy || !result.segments.length}
            onClick={() => void onSaveToMurmure()}
          >
            {handoffBusy ? "Envoi…" : "Enregistrer dans Murmure"}
          </button>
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
          <button
            type="button"
            className="ghost-btn"
            disabled={busy}
            onClick={onNewAudio}
          >
            Nouvel audio
          </button>
        </div>
      </div>
      {handoffMsg ? (
        <p className="status-line" role="status">
          {handoffMsg}
        </p>
      ) : null}

      <SpeakerEditor speakers={result.speakers} onRename={onRename} />
      <DiarizationTimeline result={result} />

      <div className="md-toggle-row">
        <button type="button" className="ghost-btn" onClick={onToggleMd}>
          {showMd ? "Masquer le Markdown" : "Voir / éditer le Markdown"}
        </button>
      </div>
      {showMd ? (
        <>
          <label className="sr-only" htmlFor="diarize-editor">
            Diarisation Markdown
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
