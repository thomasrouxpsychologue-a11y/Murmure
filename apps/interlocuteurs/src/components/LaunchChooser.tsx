"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { murmureAppUrl } from "../lib/murmure-link";
import type { ApiStatus } from "../lib/use-diarize";

/**
 * Root entry: choose phone vs desktop surface.
 * Both hit the same precision (pyannote) backend.
 */
export function LaunchChooser() {
  const [apiStatus, setApiStatus] = useState<ApiStatus | null>(null);

  useEffect(() => {
    void fetch("/api/status", { cache: "no-store" })
      .then((r) => r.json())
      .then((d: ApiStatus) => setApiStatus(d))
      .catch(() => setApiStatus({ precisionReady: false }));
  }, []);

  return (
    <div className="shell shell-chooser">
      <div className="atmosphere" aria-hidden />
      <main className="main main-chooser">
        <section className="chooser-hero" aria-label="Interlocuteurs">
          <p className="brand">Interlocuteurs</p>
          <h1 className="headline">Diarisation précise</h1>
          <p className="lede">
            Optimisé pour les exports <strong>Plaud Note (MP3 / WAV)</strong>.
            {apiStatus?.precisionReady
              ? " Pipeline principal : pyannote + Whisper large-v3."
              : " OpenAI tant que le sidecar précision (GPU) n’est pas joignable."}{" "}
            Choisissez la surface — même backend.
          </p>

          <div className="chooser-cards">
            <Link href="/mobile" className="chooser-card chooser-mobile">
              <span className="chooser-kicker">Téléphone</span>
              <span className="chooser-title">Mobile / PWA</span>
              <span className="chooser-copy">
                Importer un MP3/WAV Plaud depuis Fichiers, ou enregistrer au
                micro. Relecture tactile et export.
              </span>
            </Link>
            <Link href="/desktop" className="chooser-card chooser-desktop">
              <span className="chooser-kicker">Ordinateur</span>
              <span className="chooser-title">Bureau</span>
              <span className="chooser-copy">
                Glisser-déposer un export Plaud, frise large, renommage et
                exports JSON / SRT / Markdown.
              </span>
            </Link>
          </div>

          <p className="lede sister-lede">
            Après diarisation,{" "}
            <strong>Enregistrer dans Murmure</strong> envoie la séance dans le
            journal{" "}
            <a href={murmureAppUrl()} target="_blank" rel="noopener noreferrer">
              murmure.apps.grok.bot
            </a>
            .
          </p>

          <p className="build-chip" role="status">
            {apiStatus == null
              ? "Vérification du pipeline…"
              : apiStatus.precisionReady
                ? `Pipeline précision prêt · build ${apiStatus.buildId ?? "—"}`
                : apiStatus.openaiReady
                  ? `Précision off · OpenAI actif · build ${apiStatus.buildId ?? "—"}`
                  : `Aucun moteur prêt · build ${apiStatus.buildId ?? "—"}`}
          </p>
        </section>
      </main>
    </div>
  );
}
