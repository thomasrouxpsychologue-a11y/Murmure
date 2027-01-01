"use client";

import { NotesView } from "./NotesView";
import { parseNotes } from "../lib/notes-format";
import type { SessionPart } from "../lib/session-parts";

type TabProps = {
  parts: SessionPart[];
  selected: number;
  saved?: boolean[];
  onSelect: (index: number) => void;
};

type Props = {
  parts: SessionPart[];
  selected: number;
  saved?: boolean[];
  accepted?: boolean;
  onTreatAsSingle?: () => void;
  onAccept?: () => void;
  onSummarize?: (index: number) => void;
  summarizeBusy?: boolean;
  autoDetected?: boolean;
};

function kindLabel(part: SessionPart): string {
  if (part.kindHint === "reunion") return "Réunion";
  if (part.kindHint === "dipole") return "Dipôle";
  if (part.kindHint === "seance") return "Séance";
  return "Partie";
}

function tabNames(part: SessionPart): string {
  return parseNotes(part.text)
    .speakers.map((s) => s.label)
    .filter(Boolean)
    .join(", ");
}

/** Tabs for the detected parts, kept at the top of the screen. */
export function SessionPartTabs({ parts, selected, saved, onSelect }: TabProps) {
  return (
    <div
      className="session-part-tabs"
      role="tablist"
      aria-label="Parties de la diarisation"
      data-testid="session-part-tabs"
    >
      {parts.map((part, i) => {
        const names = tabNames(part);
        const active = i === selected;
        return (
          <button
            key={`${part.title}-${i}`}
            type="button"
            role="tab"
            id={`session-part-tab-${i}`}
            aria-selected={active}
            aria-controls="session-part-panel"
            className={active ? "session-part-tab is-active" : "session-part-tab"}
            data-testid={`session-part-tab-${i}`}
            onClick={() => onSelect(i)}
          >
            <span className="session-part-tab-label">Partie {i + 1}</span>
            {names ? <span className="session-part-tab-names">{names}</span> : null}
            {saved?.[i] ? <span className="session-part-tab-saved">enregistrée</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/** The chosen session, with its full text, then analysis once the text is accepted. */
export function SessionPartsPanel({
  parts,
  selected,
  saved,
  accepted,
  onTreatAsSingle,
  onAccept,
  onSummarize,
  summarizeBusy,
  autoDetected,
}: Props) {
  const n = parts.length;
  const index = Math.min(Math.max(selected, 0), Math.max(n - 1, 0));
  const part = parts[index];
  if (!part) return null;
  const notes = parseNotes(part.text);
  const done = Boolean(saved?.[index]);
  const fullText = part.text.trim();
  return (
    <section className="session-parts" aria-label="Parties de la diarisation">
      <header className="session-parts-head">
        <p className="session-parts-kicker">
          {autoDetected ? "Plusieurs séances détectées" : "Diarisation coupée"}
        </p>
        <h2 className="session-parts-title">
          {n} parties distinctes — notes, locuteurs et compte rendu séparés
        </h2>
        <p className="pipeline-note">
          Les onglets en haut ouvrent chaque partie. Chaque partie montre tout son texte.
        </p>
        {onTreatAsSingle ? (
          <button type="button" className="ghost-btn" onClick={onTreatAsSingle}>
            Traiter comme une seule séance
          </button>
        ) : null}
      </header>

      <article
        id="session-part-panel"
        className="session-part is-selected"
        role="tabpanel"
        aria-labelledby={`session-part-tab-${index}`}
        data-testid="session-part-panel"
      >
        <div className="session-part-bar">
          <p className="session-part-index">
            Partie {index + 1} / {n}
            <span> · {kindLabel(part)}</span>
            {done ? <span> · enregistrée</span> : null}
          </p>
          <div className="session-part-actions">
            {onAccept && !accepted ? (
              <button
                type="button"
                className="solid-btn"
                data-testid="session-part-accept"
                onClick={onAccept}
              >
                OK, ce texte est bon
              </button>
            ) : null}
            {accepted && onSummarize ? (
              <button
                type="button"
                className="solid-btn"
                data-testid={`session-part-summarize-${index}`}
                disabled={summarizeBusy}
                onClick={() => onSummarize(index)}
              >
                {summarizeBusy ? "Rédaction…" : "Lancer l’analyse choisie"}
              </button>
            ) : null}
          </div>
        </div>
        <div className="session-part-full-wrap">
          <p className="session-part-full-kicker">Texte intégral de la partie {index + 1}</p>
          <pre className="session-part-full" data-testid="session-part-full-text">
            {fullText}
          </pre>
        </div>
        {accepted ? (
          <p className="status-line" role="status" data-testid="session-part-accepted">
            Texte de la partie {index + 1} validé. Choisissez une analyse : elle ne lit que ce texte.
          </p>
        ) : (
          <p className="pipeline-note">
            Relisez tout le texte de cette partie. S’il est bon, validez-le pour proposer une analyse.
          </p>
        )}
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
    </section>
  );
}
