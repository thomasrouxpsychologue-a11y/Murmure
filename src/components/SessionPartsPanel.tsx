"use client";

import { NotesView } from "./NotesView";
import { parseNotes } from "../lib/notes-format";
import type { SessionPart } from "../lib/session-parts";

type Props = {
  parts: SessionPart[];
  selected: number;
  saved?: boolean[];
  onSelect: (index: number) => void;
  onTreatAsSingle?: () => void;
};

function kindLabel(part: SessionPart): string {
  if (part.kindHint === "reunion") return "Réunion";
  if (part.kindHint === "dipole") return "Dipôle";
  if (part.kindHint === "seance") return "Séance";
  return "Partie";
}

/** All detected sessions, each with its own formatted notes and speakers. */
export function SessionPartsPanel({
  parts,
  selected,
  saved,
  onSelect,
  onTreatAsSingle,
}: Props) {
  const n = parts.length;
  return (
    <section className="session-parts" aria-label="Parties détectées">
      <header className="session-parts-head">
        <p className="session-parts-kicker">Plusieurs séances détectées</p>
        <h2 className="session-parts-title">
          {n} parties distinctes — notes, locuteurs et compte rendu séparés
        </h2>
        <p className="pipeline-note">
          Chaque partie se lit et se rédige à part. Les textes ne sont pas mélangés.
        </p>
        {onTreatAsSingle ? (
          <button type="button" className="ghost-btn" onClick={onTreatAsSingle}>
            Traiter comme une seule séance
          </button>
        ) : null}
      </header>

      <ol className="session-parts-list">
        {parts.map((part, i) => {
          const notes = parseNotes(part.text);
          const active = i === selected;
          const done = Boolean(saved?.[i]);
          return (
            <li key={`${part.title}-${i}`}>
              <article
                className={active ? "session-part is-selected" : "session-part"}
                aria-current={active ? "true" : undefined}
              >
                <div className="session-part-bar">
                  <p className="session-part-index">
                    Partie {i + 1} / {n}
                    <span> · {kindLabel(part)}</span>
                    {done ? <span> · enregistrée</span> : null}
                  </p>
                  <button
                    type="button"
                    className={active ? "solid-btn" : "ghost-btn"}
                    onClick={() => onSelect(i)}
                  >
                    {active ? "Partie choisie" : "Choisir cette partie"}
                  </button>
                </div>
                <NotesView
                  notes={notes}
                  fallbackTitle={part.title}
                  kicker={
                    notes.turns
                      ? `${kindLabel(part)} · narration diarisée`
                      : `${kindLabel(part)} · texte intégral`
                  }
                />
              </article>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
