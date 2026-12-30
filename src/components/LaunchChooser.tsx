"use client";

import Link from "next/link";
import { INTERLOCUTEURS_LIVE_URL } from "../lib/sister-apps";

/**
 * Root entry: choose phone vs desktop for Murmure (résumé).
 * Diarization stays in Interlocuteurs.
 */
export function LaunchChooser() {
  return (
    <div className="shell shell-chooser">
      <div className="atmosphere" aria-hidden />
      <main className="main main-chooser">
        <section className="chooser-hero" aria-label="Murmure">
          <p className="brand">Murmure</p>
          <h1 className="headline">Résumé clinique</h1>
          <p className="lede">
            Une seule chose : partir d’une diarisation texte (souvent depuis{" "}
            <strong>Interlocuteurs</strong>) et produire un compte rendu.
            Téléphone et ordinateur — même parcours. Pas d’audio ici.
          </p>

          <div className="chooser-cards">
            <Link href="/mobile" className="chooser-card chooser-mobile">
              <span className="chooser-kicker">Téléphone</span>
              <span className="chooser-title">Résumé mobile</span>
              <span className="chooser-copy">
                Coller / importer le texte Interlocuteurs → choisir le plan →
                document → validation.
              </span>
            </Link>
            <Link href="/desktop" className="chooser-card chooser-desktop">
              <span className="chooser-kicker">Ordinateur</span>
              <span className="chooser-title">Résumé bureau</span>
              <span className="chooser-copy">
                Même flux résumé sur grand écran. Import texte uniquement —
                la diarisation Plaud se fait dans Interlocuteurs.
              </span>
            </Link>
          </div>

          <p className="lede sister-lede">
            Diarisation Plaud :{" "}
            <a
              href={INTERLOCUTEURS_LIVE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="sister-link"
            >
              interlocuteurs.apps.grok.bot
            </a>
          </p>
        </section>
      </main>
    </div>
  );
}
