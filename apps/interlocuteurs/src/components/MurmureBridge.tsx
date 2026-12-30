"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { isAuthSessionError, reopenPrivateAppSession } from "../lib/api-fetch";
import { answerMurmure, bridgeReturnOrigin } from "../lib/murmure-answer";
import { BRIDGE_RETURN, parseBridgeQuery } from "../lib/murmure-bridge";

type State = { kind: "working" } | { kind: "invalid" } | { kind: "error"; message: string; expired: boolean; back: string };

/** Opened by « Depuis Interlocuteurs » in Murmure: reads the files and goes straight back. */
export function MurmureBridge() {
  const [state, setState] = useState<State>({ kind: "working" });
  const started = useRef(false);

  const run = useCallback(async () => {
    const { search } = window.location;
    const req = parseBridgeQuery(search);
    if (!req) {
      setState({ kind: "invalid" });
      return;
    }
    const back = `${bridgeReturnOrigin(window.location, search)}/${req.surface}`;
    setState({ kind: "working" });
    try {
      const sealed = await answerMurmure(req);
      window.location.replace(`${back}?${BRIDGE_RETURN}#${sealed}`);
    } catch (err) {
      const expired = isAuthSessionError(err);
      setState({
        kind: "error",
        expired,
        back,
        message: expired
          ? "Session Cursor expirée — rouvrez la session pour continuer."
          : err instanceof Error && err.name === "HistoryError"
            ? err.message
            : "Lecture des fichiers Markdown impossible. Réessayez.",
      });
    }
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run();
  }, [run]);

  return (
    <div className="shell shell-chooser">
      <div className="atmosphere" aria-hidden />
      <main className="main main-chooser">
        <section className="chooser-hero" aria-label="Vers Murmure">
          <p className="brand">Interlocuteurs</p>
          <h1 className="headline">Fichiers Markdown pour Murmure</h1>
          {state.kind === "working" ? (
            <p className="lede" role="status">
              Lecture de vos diarisations, puis retour vers Murmure…
            </p>
          ) : state.kind === "invalid" ? (
            <>
              <p className="lede" role="alert">
                Cette demande est incomplète. Rouvrez « Depuis Interlocuteurs » dans Murmure.
              </p>
              <div className="cta-row">
                <Link href="/" className="ghost-btn history-download">
                  Accueil d’Interlocuteurs
                </Link>
              </div>
            </>
          ) : (
            <>
              <p className="lede status-warn" role="alert">
                {state.message}
              </p>
              <div className="cta-row">
                <button
                  type="button"
                  className="solid-btn"
                  onClick={() => (state.expired ? reopenPrivateAppSession(window.location.pathname + window.location.search) : void run())}
                >
                  {state.expired ? "Rouvrir la session" : "Réessayer"}
                </button>
                <button type="button" className="ghost-btn" onClick={() => window.location.replace(state.back)}>
                  Revenir à Murmure
                </button>
              </div>
            </>
          )}
        </section>
      </main>
    </div>
  );
}
