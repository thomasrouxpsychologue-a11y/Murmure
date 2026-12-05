"use client";

import type { DiarizationResult } from "../lib/diarization-types";
import {
  downloadDiarizationJson,
  downloadDiarizationMarkdown,
  downloadDiarizationSrt,
} from "../lib/export-diarization";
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
}: Props) {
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
