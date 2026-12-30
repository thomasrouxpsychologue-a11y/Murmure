"use client";

import { useEffect, useMemo, useState } from "react";
import { isAuthSessionError } from "../lib/api-fetch";
import { formatClockSec } from "../lib/export-diarization";
import { historyTextFile, type HistoryTextFormat } from "../lib/history-text";
import type { HistorySummary } from "../lib/history-types";
import type { MarkdownFile } from "../lib/markdown-file";
import { readMarkdownFile, useHistoryList } from "../lib/use-history";
import { HistoryTextView } from "./HistoryTextView";

type Props = {
  activeId: string | null;
  disabled?: boolean;
  /** /mobile stays OpenAI-only: no engine labels there. */
  hideEngine?: boolean;
  onOpen: (id: string) => Promise<boolean>;
  onDeleted: (id: string) => void;
};

function formatDate(iso: string): string {
  return new Intl.DateTimeFormat("fr-FR", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

function details(e: HistorySummary, hideEngine?: boolean): string {
  const extra = e.speakerCount - e.speakers.length;
  const speakers = e.speakers.join(", ") + (extra > 0 ? ` +${extra}` : "");
  return [
    formatDate(e.startedAt),
    formatClockSec(e.durationSec),
    speakers || null,
    hideEngine ? null : e.precision ? "précision pyannote" : "OpenAI",
  ]
    .filter(Boolean)
    .join(" · ");
}

function openError(err: unknown): string {
  if (isAuthSessionError(err)) return "Session Cursor expirée — rouvrez l’app depuis Cursor.";
  return err instanceof Error && err.name === "HistoryError" ? err.message : "Ouverture impossible. Réessayez.";
}

type TextView = { id: string; saved: MarkdownFile; format: HistoryTextFormat; version: string };

export function DiarizationHistory({ activeId, disabled, hideEngine, onOpen, onDeleted }: Props) {
  const h = useHistoryList();
  const [opening, setOpening] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [view, setView] = useState<TextView | null>(null);
  const [loadingText, setLoadingText] = useState<string | null>(null);
  const file = useMemo(() => (view ? historyTextFile(view.saved, view.format) : null), [view]);
  const viewId = view?.id;
  const viewVersion = view?.version;
  const latestVersion = h.entries?.find((e) => e.id === viewId)?.updatedAt;

  // Follow edits saved while the text is on screen.
  useEffect(() => {
    if (!viewId || !latestVersion || latestVersion === viewVersion) return;
    let stale = false;
    readMarkdownFile(viewId).then(
      (saved) => {
        if (!stale) setView((v) => (v?.id === viewId ? { ...v, saved, version: latestVersion } : v));
      },
      () => undefined,
    );
    return () => {
      stale = true;
    };
  }, [viewId, viewVersion, latestVersion]);

  const locked = disabled || opening !== null || deleting !== null;

  async function open(id: string) {
    setActionError(null);
    setOpening(id);
    try {
      if (await onOpen(id)) {
        requestAnimationFrame(() => document.querySelector(".result")?.scrollIntoView({ behavior: "smooth", block: "start" }));
      }
    } catch (err) {
      setActionError(openError(err));
    } finally {
      setOpening(null);
    }
  }

  async function openText(e: HistorySummary, format: HistoryTextFormat) {
    setActionError(null);
    if (view?.id === e.id && view.format === format) {
      setView(null);
      return;
    }
    setLoadingText(`${e.id}:${format}`);
    try {
      setView({ id: e.id, saved: await readMarkdownFile(e.id), format, version: e.updatedAt });
    } catch (err) {
      setActionError(openError(err));
    } finally {
      setLoadingText(null);
    }
  }

  async function remove(id: string) {
    setActionError(null);
    setDeleting(id);
    try {
      await h.remove(id);
      setView((v) => (v?.id === id ? null : v));
      onDeleted(id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Suppression impossible. Réessayez.");
    } finally {
      setDeleting(null);
      setConfirming(null);
    }
  }

  return (
    <section className="history" aria-label="Historique des diarisations">
      <h2 className="history-title">Historique des diarisations</h2>
      {actionError ? (
        <p className="status-line status-warn" role="alert">
          {actionError}
        </p>
      ) : null}
      {h.error ? (
        <div className="history-error" role="status">
          <span>{h.error}</span>
          <button type="button" className="ghost-btn" disabled={h.loading} onClick={() => void h.refresh()}>
            Recharger l’historique
          </button>
        </div>
      ) : null}
      {h.entries === null ? (
        h.error ? null : <p className="history-empty">Chargement de l’historique…</p>
      ) : h.entries.length === 0 ? (
        <p className="history-empty">Aucune diarisation enregistrée pour le moment.</p>
      ) : (
        <ul className="history-list">
          {h.entries.map((e) => (
            <li key={e.id} className={`history-item${e.id === activeId ? " is-active" : ""}`}>
              <button
                type="button"
                className="history-open"
                disabled={locked}
                aria-current={e.id === activeId ? "true" : undefined}
                onClick={() => void open(e.id)}
              >
                <span className="history-item-title">{e.title}</span>
                <span className="history-item-meta">{opening === e.id ? "Ouverture…" : details(e, hideEngine)}</span>
              </button>
              {confirming === e.id ? (
                <div className="history-actions">
                  <button
                    type="button"
                    className="ghost-btn history-danger"
                    disabled={locked}
                    onClick={() => void remove(e.id)}
                  >
                    {deleting === e.id ? "Suppression…" : "Confirmer la suppression"}
                  </button>
                  <button type="button" className="ghost-btn" disabled={locked} onClick={() => setConfirming(null)}>
                    Annuler
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="ghost-btn history-delete"
                  disabled={locked}
                  aria-label={`Supprimer ${e.title}`}
                  onClick={() => setConfirming(e.id)}
                >
                  Supprimer
                </button>
              )}
              <div className="history-actions history-formats">
                {(["md", "txt"] as const).map((format) => {
                  const shown = view?.id === e.id && view.format === format;
                  const name = format === "md" ? "Markdown (.md)" : "texte (.txt)";
                  return (
                    <button
                      key={format}
                      type="button"
                      className={`ghost-btn${shown ? " is-active" : ""}`}
                      disabled={locked || loadingText !== null}
                      aria-expanded={shown}
                      aria-label={`Ouvrir ${e.title} en ${name}`}
                      onClick={() => void openText(e, format)}
                    >
                      {loadingText === `${e.id}:${format}` ? "Ouverture…" : `Ouvrir en ${name}`}
                    </button>
                  );
                })}
              </div>
              {file && view?.id === e.id ? <HistoryTextView file={file} onClose={() => setView(null)} /> : null}
            </li>
          ))}
        </ul>
      )}
      {h.more ? (
        <button type="button" className="ghost-btn history-more" disabled={h.loading} onClick={() => void h.loadMore()}>
          Afficher plus
        </button>
      ) : null}
    </section>
  );
}
