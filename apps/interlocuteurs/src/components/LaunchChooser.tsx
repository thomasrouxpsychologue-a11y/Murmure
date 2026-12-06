"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { MURMURE_LIVE_URL } from "../lib/murmure-link";
import type { ApiStatus } from "../lib/use-diarize";

/**
 * Root entry: choose phone vs desktop surface.
 * Published path: Plaud import → OpenAI diarize → narration → étape 2.
 */
export function LaunchChooser() {
  const [apiStatus, setApiStatus] = useState<ApiStatus | null>(null);

  useEffect(() => {
    void fetch("/api/status", { cache: "no-store" })
      .then((r) => r.json())
      .then((d: ApiStatus) => setApiStatus(d))
      .catch(() => setApiStatus({ openaiReady: false }));
  }, []);

  return (
    <div className="shell shell-chooser">
      <div className="atmosphere" aria-hidden />
      <main className="main main-chooser">
        <section className="chooser-hero" aria-label="Interlocuteurs">
          <p className="brand">Interlocuteurs</p>
          <h1 className="headline">Étape 1 · Plaud → texte</h1>
          <p className="lede">
            Importez un export <strong>Plaud Note (MP3 / WAV)</strong>, obtenez
            une narration diarisée (OpenAI), puis enregistrez le texte pour
            l’étape 2 (Murmure).
          </p>

          <div className="chooser-cards">
            <Link href="/mobile" className="chooser-card chooser-mobile">
              <span className="chooser-kicker">Téléphone</span>
              <span className="chooser-title">Mobile / PWA</span>
              <span className="chooser-copy">
                Importer un MP3/WAV Plaud depuis Fichiers, lire la narration,
                enregistrer pour l’étape 2.
              </span>
            </Link>
            <Link href="/desktop" className="chooser-card chooser-desktop">
              <span className="chooser-kicker">Ordinateur</span>
              <span className="chooser-title">Bureau</span>
              <span className="chooser-copy">
                Glisser-déposer un export Plaud, renommer les locuteurs,
                enregistrer le texte pour Murmure.
              </span>
            </Link>
          </div>

          <p className="lede sister-lede">
            Après diarisation,{" "}
            <strong>Enregistrer le texte pour l’étape 2</strong> envoie la
            narration vers{" "}
            <a href={MURMURE_LIVE_URL} target="_blank" rel="noopener noreferrer">
              murmure.apps.grok.bot
            </a>
            .
          </p>

          <p className="build-chip" role="status">
            {apiStatus == null
              ? "Vérification du pipeline…"
              : apiStatus.openaiReady
                ? `OpenAI actif · build ${apiStatus.buildId ?? "—"}`
                : `OpenAI off · build ${apiStatus.buildId ?? "—"}`}
          </p>
        </section>
      </main>
    </div>
  );
}
