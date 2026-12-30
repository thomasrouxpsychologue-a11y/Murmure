"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  askInterlocuteurs,
  BridgeFailure,
  checkFile,
  dropInterlocuteursReturn,
  handoffFromFile,
  interlocuteursOrigin,
  lostProblem,
  reopenSession,
  takeInterlocuteursReturn,
  takePending,
  type BridgeAsk,
  type BridgeProblem,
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
/** Still here this long after leaving: the browser did not open Interlocuteurs. */
const STUCK_MS = 15_000;

function details(f: BridgeFile): string {
  const extra = f.speakerCount - f.speakers.length;
  const date = new Intl.DateTimeFormat("fr-FR", { dateStyle: "medium", timeStyle: "short" }).format(new Date(f.startedAt));
  return [date, formatFileDuration(f.durationSec), f.speakers.join(", ") + (extra > 0 ? ` +${extra}` : "")].filter(Boolean).join(" · ");
}

/** Pick one of the viewer's Markdown files saved in Interlocuteurs. */
export function InterlocuteursFiles({ surface, disabled, onPick }: Props) {
  const [list, setList] = useState<FileList | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [problem, setProblem] = useState<BridgeProblem | null>(null);
  const [leaving, setLeaving] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const pickRef = useRef(onPick);
  useEffect(() => {
    pickRef.current = onPick;
  }, [onPick]);

  const pick = useCallback(async (content: BridgeContent) => {
    setWorking(content.file.id);
    setProblem(null);
    try {
      const refused = checkFile(content);
      if (refused) setProblem(refused);
      else await pickRef.current(handoffFromFile(content, surface));
    } catch (err) {
      setProblem({ message: err instanceof Error && err.message ? err.message : "Lecture impossible. Réessayez." });
    } finally {
      setWorking(null);
    }
  }, [surface]);

  async function ask(what: string, opts: BridgeAsk = {}) {
    setWorking(what);
    setProblem(null);
    try {
      await askInterlocuteurs(surface, opts);
      setLeaving(true);
    } catch (err) {
      setProblem(err instanceof BridgeFailure ? err.problem : { message: "Lecture impossible. Réessayez.", retry: opts, manual: true });
      setWorking(null);
    }
  }

  useEffect(() => {
    if (!leaving) return;
    const stop = (tell: boolean) => {
      // Kept when telling, so that a late navigation still finds it on return.
      const pending = takePending(tell);
      setLeaving(false);
      setWorking(null);
      if (tell) setProblem(lostProblem(pending));
    };
    // Coming back with the Back button restores this page as it was left.
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) stop(false);
    };
    // A home-screen app can open Interlocuteurs in another window and stay here.
    let hidden = false;
    const onVisible = () => {
      if (document.visibilityState === "hidden") hidden = true;
      else if (hidden) stop(true);
    };
    const timer = setTimeout(() => {
      if (!hidden) stop(true);
    }, STUCK_MS);
    window.addEventListener("pageshow", onShow);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pageshow", onShow);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [leaving]);

  useEffect(() => {
    const back = takeInterlocuteursReturn();
    if (!back) return;
    setWorking("list");
    void back.then((r) => {
      if (!dropInterlocuteursReturn()) return;
      setWorking(null);
      if (r.kind === "list") setList(r.list);
      else if (r.kind === "error") setProblem(r.problem);
      else void pick(r.content);
    });
  }, [pick]);

  const shown = list !== null || problem !== null;
  useEffect(() => {
    if (shown) ref.current?.scrollIntoView({ block: "nearest" });
  }, [shown, problem]);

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
                  setProblem(null);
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
      {problem ? (
        <div className="from-files-problem">
          <p className="from-files-error" role="alert">
            {problem.message}
          </p>
          <div className="from-files-actions">
            {problem.signIn ? (
              <button type="button" className="solid-btn" onClick={reopenSession}>
                Rouvrir la session
              </button>
            ) : null}
            {problem.retry ? (
              <button type="button" className="solid-btn" disabled={locked} onClick={() => void ask("list", problem.retry)}>
                Réessayer
              </button>
            ) : null}
            {problem.manual ? (
              <a className="ghost-btn" href={`${interlocuteursOrigin()}/${surface}`} target="_blank" rel="noopener noreferrer">
                Ouvrir l’historique
              </a>
            ) : null}
            <button
              type="button"
              className="ghost-btn"
              onClick={() => {
                takePending();
                setProblem(null);
              }}
            >
              {list ? "Masquer" : "Revenir à l’import"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
