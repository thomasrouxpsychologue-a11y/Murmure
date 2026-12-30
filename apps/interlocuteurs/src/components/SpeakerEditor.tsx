"use client";

import type { DiarizationSpeaker } from "../lib/diarization-types";
import { nameKey } from "../lib/import-options";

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
  /** People listed before the import, offered for the voices left unnamed. */
  people?: string[];
  onRename: (speakerId: string, label: string) => void;
};

export function SpeakerEditor({ speakers, people, onRename }: Props) {
  if (!speakers.length) return null;
  const used = new Set(speakers.map((s) => nameKey(s.label)));
  const free = (people ?? []).filter((p) => !used.has(nameKey(p)));

  return (
    <div className="speaker-editor" aria-label="Interlocuteurs">
      <p className="speaker-editor-title">Interlocuteurs</p>
      {free.length ? <p className="people-hint speaker-free">À attribuer : {free.join(", ")}</p> : null}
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
            {free.length && /^Locuteur( \d+)?$/.test(spk.label) ? (
              <span className="speaker-choices">
                {free.map((p) => (
                  <button key={p} type="button" className="speaker-choice" aria-label={`Nommer ${spk.label} ${p}`} onClick={() => onRename(spk.id, p)}>
                    {p}
                  </button>
                ))}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
