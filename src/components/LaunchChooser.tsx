"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { takeStrayReturn } from "../lib/interlocuteurs-client";
import { INTERLOCUTEURS_LIVE_URL } from "../lib/sister-apps";
import "../app/interlocuteurs-files.css";

/**
 * Root entry: choose phone, iPad or desktop for Murmure (résumé).
 * Diarization stays in Interlocuteurs.
 */
export function LaunchChooser() {
  // Interlocuteurs opens `/?from=interlocuteurs…`: carry that to the chosen surface.
  const [handoff, setHandoff] = useState("");
  const [stray, setStray] = useState<ReturnType<typeof takeStrayReturn>>(null);
  useEffect(() => {
    const back = takeStrayReturn();
    if (back) setStray(back);
    const params = new URLSearchParams(window.location.search);
    if (params.get("from") === "interlocuteurs" && params.get("via")) {
      setHandoff(`?${params.toString()}`);
    }
  }, []);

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
            Téléphone, iPad et ordinateur — même parcours. Le résumé n’envoie
            pas d’audio. Un enregistrement se découpe par séance, sans
            diarisation.
          </p>

          {handoff ? (
            <p className="step-complete-toast" role="status">
              Narration Interlocuteurs prête — choisissez votre appareil pour
              continuer.
            </p>
          ) : null}

          {stray ? (
            <div className="from-files-problem" style={{ marginBottom: "1.25rem" }}>
              <p className="from-files-error" role="alert">
                Les fichiers d’Interlocuteurs ne sont pas arrivés jusqu’à Murmure. Cela peut arriver quand la connexion a dû être
                renouvelée en route.{" "}
                {stray.surface ? "Revenez à votre page" : "Choisissez votre appareil ci-dessous"}, puis touchez de nouveau « Depuis
                Interlocuteurs ».
              </p>
              {stray.surface ? (
                <div className="from-files-actions">
                  <Link href={`/${stray.surface}`} className="ghost-btn">
                    Revenir au résumé
                  </Link>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="chooser-cards">
            <Link href={`/mobile${handoff}`} className="chooser-card chooser-mobile">
              <span className="chooser-kicker">Téléphone</span>
              <span className="chooser-title">Résumé mobile</span>
              <span className="chooser-copy">
                Coller / importer le texte Interlocuteurs → choisir le plan →
                document → validation.
              </span>
            </Link>
            <Link href={`/ipad${handoff}`} className="chooser-card chooser-ipad">
              <span className="chooser-kicker">iPad</span>
              <span className="chooser-title">Confort tactile</span>
              <span className="chooser-copy">
                Lecture confortable des notes, en portrait comme en paysage.
                Le plan reste à côté du texte en paysage.
              </span>
            </Link>
            <Link href={`/desktop${handoff}`} className="chooser-card chooser-desktop">
              <span className="chooser-kicker">Ordinateur</span>
              <span className="chooser-title">Résumé bureau</span>
              <span className="chooser-copy">
                Même flux résumé sur grand écran. Import texte uniquement —
                la diarisation Plaud se fait dans Interlocuteurs.
              </span>
            </Link>
            <Link href="/seances" className="chooser-card chooser-seances">
              <span className="chooser-kicker">Audio</span>
              <span className="chooser-title">Découper par séance</span>
              <span className="chooser-copy">
                Un enregistrement, une copie par séance. L’original reste
                intact. Ce n’est pas une diarisation.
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
