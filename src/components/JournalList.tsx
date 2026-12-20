"use client";

import type { DiaryEntry } from "../lib/types";
import { formatEntryTime, previewText } from "../lib/format";
import { groupByDay } from "../lib/storage";

type Props = {
  entries: DiaryEntry[];
  query: string;
  onQuery: (q: string) => void;
  onOpen: (id: string) => void;
  /** Highlight the open note (desktop split journal). */
  activeId?: string | null;
};

export function JournalList({
  entries,
  query,
  onQuery,
  onOpen,
  activeId = null,
}: Props) {
  const groups = groupByDay(entries);

  return (
    <section className="journal" aria-label="Journal">
      <label className="search">
        <span className="sr-only">Rechercher</span>
        <input
          type="search"
          placeholder="Rechercher dans les textes…"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          enterKeyHint="search"
        />
      </label>

      {groups.length === 0 ? (
        <p className="empty">
          {query
            ? "Aucune note ne correspond à cette recherche."
            : "Votre journal est vide. Importez une première diarisation texte."}
        </p>
      ) : (
        groups.map((g) => (
          <div key={g.dayKey} className="day-group">
            <h2 className="day-label">{g.label}</h2>
            <ul className="entry-list">
              {g.items.map((e) => (
                <li key={e.id}>
                  <button
                    type="button"
                    className={
                      e.id === activeId ? "entry-row is-active" : "entry-row"
                    }
                    onClick={() => onOpen(e.id)}
                  >
                    <div className="entry-meta">
                      <time dateTime={e.createdAt}>{formatEntryTime(e.createdAt)}</time>
                      {e.demoMode ? <span className="badge">Démo</span> : null}
                    </div>
                    <strong className="entry-title">{e.title}</strong>
                    <span className="entry-preview">{previewText(e.transcript)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}
