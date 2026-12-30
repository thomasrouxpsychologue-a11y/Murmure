"use client";

import type { DiarizationSpeaker } from "../lib/diarization-types";

const SPEAKER_COLORS = [
  "#c46b3a",
  "#7db88a",
  "#d4a25a",
  "#6a9bb8",
  "#b87d9a",
  "#9a8f6a",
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
                maxLength={200}
              />
            </label>
          </li>
        ))}
      </ul>
    </div>
  );
}
