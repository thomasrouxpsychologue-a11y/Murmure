"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  askInterlocuteurs,
  dropInterlocuteursReturn,
  handoffFromFile,
  takeInterlocuteursReturn,
  type FileList,
} from "../lib/interlocuteurs-client";
import { formatFileDuration } from "../lib/interlocuteurs-file";
import type { BridgeContent, BridgeFile, BridgeSurface } from "../lib/murmure-bridge";
import type { InterlocuteursHandoffV1 } from "../lib/sister-apps";
import "../app/interlocuteurs-files.css";

type Props = {
  surface: BridgeSurface;
  disabled: boolean;
  onPick: (handoff: InterlocuteursHandoffV1) => Promise<void>;
};

const PAGE = 50;

function details(f: BridgeFile): string {
  const extra = f.speakerCount - f.speakers.length;
  const date = new Intl.DateTimeFormat("fr-FR", { dateStyle: "medium", timeStyle: "short" }).format(new Date(f.startedAt));
  return [date, formatFileDuration(f.durationSec), f.speakers.join(", ") + (extra > 0 ? ` +${extra}` : "")].filter(Boolean).join(" · ");
}

const messageOf = (err: unknown) => (err instanceof Error && err.message ? err.message : "Lecture impossible. Réessayez.");

/** Pick one of the viewer's Markdown files saved in Interlocuteurs. */
export function InterlocuteursFiles({ surface, disabled, onPick }: Props) {
  const [list, setList] = useState<FileList | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const pickRef = useRef(onPick);
  useEffect(() => {
    pickRef.current = onPick;
  }, [onPick]);

  const pick = useCallback(async (content: BridgeContent) => {
    setWorking(content.file.id);
    setError(null);
    try {
      await pickRef.current(handoffFromFile(content, surface));
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setWorking(null);
    }
  }, [surface]);

  async function ask(what: string, opts: { offset?: number; fileId?: string } = {}) {
    setWorking(what);
    setError(null);
    try {
      await askInterlocuteurs(surface, opts);
    } catch (err) {
      setError(messageOf(err));
      setWorking(null);
    }
  }

  useEffect(() => {
    const back = takeInterlocuteursReturn();
    if (back) {
      setWorking("list");
      void back.then((r) => {
        if (!dropInterlocuteursReturn()) return;
        setWorking(null);
        if (r.kind === "list") setList(r.list);
        else if (r.kind === "error") setError(r.message);
        else void pick(r.content);
      });
    }
    // Coming back with the Back button restores this page as it was left.
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) setWorking(null);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [pick]);

  const shown = list !== null || error !== null;
  useEffect(() => {
    if (shown) ref.current?.scrollIntoView({ block: "nearest" });
  }, [shown]);

  const locked = disabled || working !== null;

  return (
    <div className="from-files" ref={ref}>
      {list ? (
        <section className="from-files-panel" aria-label="Depuis Interlocuteurs">
          <div className="from-files-head">
            <h2>Depuis Interlocuteurs</h2>
            <div className="from-files-actions">
              <button type="button" className="ghost-btn" disabled={locked} onClick={() => void ask("list", { offset: list.offset })}>
                {working === "list" ? "Actualisation…" : "Actualiser"}
              </button>
              <button
                type="button"
                className="ghost-btn"
                disabled={locked}
                onClick={() => {
                  setList(null);
                  setError(null);
                }}
              >
                Fermer
              </button>
            </div>
          </div>
          {list.files.length === 0 ? (
            <p className="from-files-note">
              Aucun fichier Markdown dans Interlocuteurs pour le moment. Chaque diarisation terminée y est enregistrée automatiquement.
            </p>
          ) : (
            <>
              <p className="from-files-note">Choisissez un fichier Markdown pour en faire un résumé.</p>
              <ul className="from-files-list">
                {list.files.map((f) => (
                  <li key={f.id}>
                    <button
                      type="button"
                      className="from-files-item"
                      disabled={locked}
                      onClick={() => {
                        const ready = list.contents.get(f.id);
                        void (ready ? pick(ready) : ask(f.id, { fileId: f.id }));
                      }}
                    >
                      <span className="from-files-title">{f.title}</span>
                      <span className="from-files-meta">{working === f.id ? "Ouverture…" : details(f)}</span>
                      <span className="from-files-name">{f.filename}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {list.more || list.offset > 0 ? (
            <div className="from-files-actions">
              {list.offset > 0 ? (
                <button type="button" className="ghost-btn" disabled={locked} onClick={() => void ask("page", { offset: Math.max(0, list.offset - PAGE) })}>
                  Plus récents
                </button>
              ) : null}
              {list.more ? (
                <button type="button" className="ghost-btn" disabled={locked} onClick={() => void ask("page", { offset: list.offset + PAGE })}>
                  Plus anciens
                </button>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : (
        <button type="button" className="import-file-btn from-files-open" disabled={locked} onClick={() => void ask("list")}>
          <span className="import-file-icon" aria-hidden>
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round">
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
              <path d="M8 12.5h8M8 16h5" />
            </svg>
          </span>
          <span className="import-file-copy">
            <strong>Depuis Interlocuteurs</strong>
            <span>{working ? "Lecture de vos fichiers Markdown…" : "Choisir un de vos fichiers Markdown enregistrés."}</span>
          </span>
        </button>
      )}
      {error ? (
        <p className="from-files-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
