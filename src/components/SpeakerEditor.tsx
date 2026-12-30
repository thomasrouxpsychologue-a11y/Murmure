"use client";

import type { DiarizationSpeaker } from "../lib/diarization-types";

/** Same hue order as Interlocuteurs, lightened for reading on dark green. */
const SPEAKER_COLORS = [
  "#f09a68",
  "#8fd3a0",
  "#f0c674",
  "#86c1e6",
  "#e3a1c4",
  "#b9adf0",
  "#7fd6cf",
  "#f28f8f",
];

export function speakerColor(index: number): string {
  return SPEAKER_COLORS[index % SPEAKER_COLORS.length]!;
}

type Props = {
  speakers: DiarizationSpeaker[];
  onRename: (speakerId: string, label: string) => void;
};

export function SpeakerEditor({ speakers, onRename }: Props) {
  if (!speakers.length) return null;

  return (
    <div className="speaker-editor" aria-label="Interlocuteurs">
      <p className="speaker-editor-title">Interlocuteurs</p>
      <ul className="speaker-list">
        {speakers.map((spk, i) => (
          <li key={spk.id} className="speaker-row">
            <span
              className="speaker-swatch"
              style={{ background: speakerColor(i) }}
              aria-hidden
            />
            <label className="speaker-label">
              <span className="sr-only">Nom de {spk.label}</span>
              <input
                type="text"
                value={spk.label}
                onChange={(e) => onRename(spk.id, e.target.value)}
                maxLength={60}
              />
            </label>
          </li>
        ))}
      </ul>
    </div>
  );
}
