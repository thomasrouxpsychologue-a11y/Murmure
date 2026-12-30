"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { isAuthSessionError, reopenPrivateAppSession } from "../lib/api-fetch";
import { answerMurmure, bridgeReturnOrigin } from "../lib/murmure-answer";
import { BRIDGE_ABANDON, BRIDGE_RETURN, parseBridgeQuery, type BridgeSurface } from "../lib/murmure-bridge";

type State =
  | { kind: "working"; back: string | null }
  | { kind: "invalid"; back: string }
  | { kind: "error"; message: string; expired: boolean; back: string };

/** After this, offer a way out while still reading. */
const SLOW_MS = 8_000;
const GIVE_UP_MS = 60_000;
const FAILED = "Lecture des fichiers Markdown impossible. Réessayez ou revenez à Murmure.";

function guessSurface(): BridgeSurface {
  const ua = navigator.userAgent;
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return "ipad";
  return /Android|iPhone|iPod|Mobile/i.test(ua) ? "mobile" : "desktop";
}

function withDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("late")), GIVE_UP_MS);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Opened by « Depuis Interlocuteurs » in Murmure: reads the files and goes straight back. */
export function MurmureBridge() {
  const [state, setState] = useState<State>({ kind: "working", back: null });
  const started = useRef(false);
  const left = useRef(false);

  const run = useCallback(async () => {
    const { search } = window.location;
    const origin = bridgeReturnOrigin(window.location, search);
    const req = parseBridgeQuery(search);
    if (!req) {
      setState({ kind: "invalid", back: `${origin}/${guessSurface()}` });
      return;
    }
    const back = `${origin}/${req.surface}`;
    setState({ kind: "working", back: null });
    const slow = setTimeout(() => setState({ kind: "working", back }), SLOW_MS);
    try {
      const sealed = await withDeadline(answerMurmure(req));
      if (!left.current) window.location.replace(`${back}?${BRIDGE_RETURN}#${sealed}`);
    } catch (err) {
      const expired = isAuthSessionError(err);
      setState({
        kind: "error",
        expired,
        back,
        message: expired
          ? "La session d’Interlocuteurs a expiré. Rouvrez-la pour continuer, ou revenez à Murmure."
          : err instanceof Error && err.name === "HistoryError"
            ? err.message
            : FAILED,
      });
    } finally {
      clearTimeout(slow);
    }
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run();
  }, [run]);

  function goBack(back: string, marker: string) {
    left.current = true;
    window.location.replace(`${back}?${marker}`);
  }

  return (
    <div className="shell shell-chooser">
      <div className="atmosphere" aria-hidden />
      <main className="main main-chooser">
        <section className="chooser-hero" aria-label="Vers Murmure">
          <p className="brand">Interlocuteurs</p>
          <h1 className="headline">Fichiers Markdown pour Murmure</h1>
          {state.kind === "working" ? (
            <>
              <p className="lede" role="status">
                {state.back ? "La lecture prend plus de temps que prévu…" : "Lecture de vos diarisations, puis retour vers Murmure…"}
              </p>
              {state.back ? (
                <div className="cta-row">
                  <button type="button" className="ghost-btn" onClick={() => goBack(state.back!, BRIDGE_ABANDON)}>
                    Revenir à Murmure
                  </button>
                </div>
              ) : null}
            </>
          ) : state.kind === "invalid" ? (
            <>
              <p className="lede status-warn" role="alert">
                La demande de Murmure s’est perdue en route, souvent pendant la connexion. Revenez à Murmure et touchez de nouveau
                « Depuis Interlocuteurs ».
              </p>
              <div className="cta-row">
                <button type="button" className="solid-btn" onClick={() => goBack(state.back, BRIDGE_RETURN)}>
                  Revenir à Murmure
                </button>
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
                <button type="button" className="ghost-btn" onClick={() => goBack(state.back, BRIDGE_ABANDON)}>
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
