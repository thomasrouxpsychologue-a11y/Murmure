"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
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
            Pipeline principal : <strong>pyannote + Whisper</strong> (sidecar
            local). Choisissez la surface adaptée — même backend de précision.
          </p>

          <div className="chooser-cards">
            <Link href="/mobile" className="chooser-card chooser-mobile">
              <span className="chooser-kicker">Téléphone</span>
              <span className="chooser-title">Mobile / PWA</span>
              <span className="chooser-copy">
                Enregistrer ou importer, relecture tactile, export. Idéal en
                séance ou sur le terrain.
              </span>
            </Link>
            <Link href="/desktop" className="chooser-card chooser-desktop">
              <span className="chooser-kicker">Ordinateur</span>
              <span className="chooser-title">Bureau</span>
              <span className="chooser-copy">
                Glisser-déposer, frise large, renommage et exports JSON / SRT /
                Markdown.
              </span>
            </Link>
          </div>

          <p className="build-chip" role="status">
            {apiStatus == null
              ? "Vérification du pipeline…"
              : apiStatus.precisionReady
                ? `Pipeline précision prêt · build ${apiStatus.buildId ?? "—"}`
                : `Pipeline précision off — démarrez le sidecar (HF_TOKEN, GPU conseillé) · build ${apiStatus.buildId ?? "—"}`}
          </p>
        </section>
      </main>
    </div>
  );
}
