"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { apiFetch } from "../lib/api-fetch";
import { readJsonResponse } from "../lib/http-json";
import { MURMURE_LIVE_URL } from "../lib/murmure-link";
import { resultMeta } from "../lib/history-types";
import type { ApiStatus } from "../lib/use-diarize";
import { useSavedResult } from "../lib/use-history";
import { DiarizationHistory } from "./DiarizationHistory";
import { handOffPiece } from "../lib/cut-handoff";
import { DiarizeResultPanel } from "./DiarizeResultPanel";
import type { PartResume } from "./SessionAudioParts";

/**
 * Root entry: choose phone, iPad or desktop surface.
 * Phone and iPad = OpenAI only. Desktop = pyannote path visible, OpenAI until secrets.
 */
export function LaunchChooser() {
  const [apiStatus, setApiStatus] = useState<ApiStatus | null>(null);
  const router = useRouter();
  const saved = useSavedResult();
  const [surface, setSurface] = useState<"mobile" | "ipad" | "desktop">("desktop");

  useEffect(() => {
    const ua = navigator.userAgent;
    // iPadOS Safari presents itself as a Mac; touch support gives it away.
    if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) setSurface("ipad");
    else if (/Android|iPhone|iPod|Mobile/i.test(ua)) setSurface("mobile");
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const r = await apiFetch("/api/status");
        const d = await readJsonResponse<ApiStatus>(r, "Statut indisponible");
        if (!r.ok) throw new Error("status-not-ok");
        setApiStatus(d);
      } catch {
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
          <h1 className="headline">Diarisation Plaud → texte</h1>
          <p className="lede">
            Une seule chose : importer un export <strong>Plaud Note</strong>{" "}
            (WAV, MP3, M4A, ALAC, FLAC…) et obtenir une narration diarisée.
            Le résumé se fait dans Murmure.
          </p>

          <div className="chooser-cards">
            <Link href="/mobile" className="chooser-card chooser-mobile">
              <span className="chooser-kicker">Téléphone</span>
              <span className="chooser-title">OpenAI seul</span>
              <span className="chooser-copy">
                Import Plaud → diarisation OpenAI → narration. Sans sidecar ni
                réglages GPU.
              </span>
            </Link>
            <Link href="/ipad" className="chooser-card chooser-ipad">
              <span className="chooser-kicker">iPad</span>
              <span className="chooser-title">Confort tactile</span>
              <span className="chooser-copy">
                Diarisation OpenAI avec une mise en page plus large, en portrait
                comme en paysage. Sans sidecar ni réglages GPU.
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
            <Link href="/decoupe" className="chooser-card chooser-decoupe">
              <span className="chooser-kicker">Outil</span>
              <span className="chooser-title">Découper un audio</span>
              <span className="chooser-copy">
                Placez vos coupes sur la forme d’onde, exportez les morceaux ou
                importez-en un pour la diarisation.
              </span>
            </Link>
          </div>

          <p className="lede sister-lede">
            <Link href="/parametres">Paramètres</Link>
            {" — "}
            relier le compte Plaud.
          </p>

          <p className="lede sister-lede">
            Pour le résumé, ouvrez{" "}
            <a href={MURMURE_LIVE_URL} target="_blank" rel="noopener noreferrer">
              Murmure
            </a>{" "}
            après la narration (ou via « Ouvrir Murmure · résumé »).
          </p>
        </section>

        {saved.entry ? (
          <DiarizeResultPanel
            key={saved.entry.id}
            title={saved.entry.result.title}
            meta={resultMeta(saved.entry)}
            result={saved.entry.result}
            markdown={saved.entry.markdown}
            showMd={saved.showMd}
            busy={false}
            onRename={saved.rename}
            onToggleMd={() => saved.setShowMd((v) => !v)}
            onMarkdownChange={saved.setMarkdown}
            onNewAudio={() => router.push(`/${surface}`)}
            compact={surface === "mobile"}
            surface={surface === "ipad" ? "mobile" : surface}
            saveState={saved.saveState}
            saveError={saved.saveError}
            onRetrySave={saved.retrySave}
            historyId={saved.entry.id}
            onResumePart={(resume: PartResume) => {
              handOffPiece(resume.file, { speakerCount: resume.speakerCount, people: resume.people });
              router.push(`/${surface}`);
            }}
          />
        ) : null}

        <DiarizationHistory
          activeId={saved.entry?.id ?? null}
          onOpen={saved.open}
          onDeleted={(id) => {
            if (saved.entry?.id === id) saved.clear();
          }}
        />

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
      </main>
    </div>
  );
}
