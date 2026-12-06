"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  apiFetch,
  isAuthSessionError,
  rememberAuthorizeUrl,
  AuthSessionError,
} from "../lib/api-fetch";
import { readJsonResponse } from "../lib/http-json";
import { MURMURE_LIVE_URL } from "../lib/murmure-link";
import type { ApiStatus } from "../lib/use-diarize";

/**
 * Root entry: choose phone vs desktop surface.
 * Phone = OpenAI only. Desktop = pyannote path visible, OpenAI until secrets.
 */
export function LaunchChooser() {
  const [apiStatus, setApiStatus] = useState<ApiStatus | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const r = await apiFetch("/api/status");
        const d = await readJsonResponse<ApiStatus>(r, "Statut indisponible");
        if (!r.ok) throw new Error("status-not-ok");
        setApiStatus(d);
      } catch (err) {
        if (err instanceof AuthSessionError && err.authorizeUrl) {
          rememberAuthorizeUrl(err.authorizeUrl);
        } else if (isAuthSessionError(err)) {
          /* reconnect CTA lives on /mobile */
        }
        setApiStatus({
          openaiReady: false,
          setupHint:
            "Session Cursor requise — rouvrez l’app depuis Cursor (téléphone inclus).",
        });
      }
    })();
  }, []);

  return (
    <div className="shell shell-chooser">
      <div className="atmosphere" aria-hidden />
      <main className="main main-chooser">
        <section className="chooser-hero" aria-label="Interlocuteurs">
          <p className="brand">Interlocuteurs</p>
          <h1 className="headline">Étape 1 · Plaud → texte</h1>
          <p className="lede">
            Importez un export <strong>Plaud Note</strong> (WAV, MP3, M4A, ALAC, FLAC…), obtenez
            une narration diarisée, puis enregistrez le texte pour l’étape 2
            (Murmure).
          </p>

          <div className="chooser-cards">
            <Link href="/mobile" className="chooser-card chooser-mobile">
              <span className="chooser-kicker">Téléphone</span>
              <span className="chooser-title">OpenAI seul</span>
              <span className="chooser-copy">
                Import Plaud → diarisation OpenAI → narration → enregistrer pour
                l’étape 2. Sans sidecar ni réglages GPU.
              </span>
            </Link>
            <Link href="/desktop" className="chooser-card chooser-desktop">
              <span className="chooser-kicker">Ordinateur</span>
              <span className="chooser-title">Précision + OpenAI</span>
              <span className="chooser-copy">
                Chemin pyannote visible (URL + token à lier plus tard). OpenAI
                en secours tant que les secrets n’existent pas.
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
              : [
                  apiStatus.precisionReady
                    ? "précision prête"
                    : "précision · desktop à configurer",
                  apiStatus.openaiReady ? "OpenAI actif" : "OpenAI off",
                  `build ${apiStatus.buildId ?? "—"}`,
                ].join(" · ")}
          </p>
        </section>
      </main>
    </div>
  );
}
