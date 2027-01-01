"use client";

import Link from "next/link";
import { useRef, useState, type ReactNode } from "react";
import { formatRemaining } from "../lib/import-eta";
import { MURMURE_LIVE_URL } from "../lib/murmure-link";
import { PLAUD_FILE_ACCEPT } from "../lib/plaud-audio";
import type { useDiarize } from "../lib/use-diarize";
import { useKeptPicker } from "../lib/use-kept-picker";
import { DiarizationHistory } from "./DiarizationHistory";
import { DiarizeResultPanel } from "./DiarizeResultPanel";
import type { PartResume } from "./SessionAudioParts";
import { ImportQueuePanel } from "./ImportQueuePanel";
import { PausedImports } from "./PausedImports";
import { PlaudCloudPanel } from "./PlaudCloudPanel";
import "./desktop.css";
import "./ipad.css";

type Props = {
  d: ReturnType<typeof useDiarize>;
  canImport: boolean;
  /** People step shown once a file is chosen. */
  step: ReactNode;
  /** /ipad: same layout adapted to touch, OpenAI only. */
  ipad?: boolean;
};

const STEPS = ["Envoi", "Préparation", "Diarisation", "Enregistrement"];

/** Step and share done, read from the progress message. */
function progressOf(message: string | null): { step: number; share: number | null } | null {
  if (!message) return null;
  const m = message.match(/(\d+)\/(\d+)/);
  const share = m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : null;
  if (/^(Fichier sélectionné|Vérification|Découpage|Audio →|Précision non prête|Envoi audio)/.test(message)) {
    return { step: 0, share: message.startsWith("Envoi") ? share : null };
  }
  if (/^(Conversion|Repérage des voix|Repérage du nombre)/.test(message)) return { step: 1, share: null };
  if (message.startsWith("Diarisation")) return { step: 2, share };
  if (/^(Partie|Récupération de la progression|Assemblage des voix|Précision indisponible|OpenAI répond lentement)/.test(message)) return { step: 2, share: null };
  if (message.startsWith("Enregistrement")) return { step: 3, share: null };
  return null;
}

function ImportProgress({ message, remainingMs }: { message: string | null; remainingMs: number | null }) {
  // Retry notices keep the last known step on screen.
  const last = useRef<{ step: number; share: number | null }>({ step: 0, share: null });
  const now = progressOf(message);
  if (now) last.current = now;
  const { step, share } = last.current;
  return (
    <div className="desk-progress">
      <ol className="desk-steps" aria-label="Étapes de l’import">
        {STEPS.map((label, i) => (
          <li key={label} className={i < step ? "is-done" : i === step ? "is-current" : ""} aria-current={i === step ? "step" : undefined}>
            <span aria-hidden>{i < step ? "✓" : i + 1}</span>
            {label}
          </li>
        ))}
      </ol>
      {share === null ? (
        <div className="progress-pulse" aria-hidden>
          <span />
        </div>
      ) : (
        <div className="desk-bar" role="progressbar" aria-label={STEPS[step]} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
          <span style={{ width: `${Math.max(3, share * 100)}%` }} />
        </div>
      )}
      <p className="status-line" role="status">
        {message}
        {remainingMs ? <span className="remaining-time">{formatRemaining(remainingMs)}</span> : null}
      </p>
    </div>
  );
}

function StopWork({ d }: { d: ReturnType<typeof useDiarize> }) {
  if (!d.canStop) return null;
  return (
    <div className="stop-row">
      <button type="button" id="stop-work" className="stop-btn" onClick={d.stopWork}>
        Arrêter
      </button>
    </div>
  );
}

export function DesktopLayout({ d, canImport, step, ipad = false }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const picker = useKeptPicker();
  const [dragActive, setDragActive] = useState(false);
  const precisionUp = Boolean(d.apiStatus?.precisionReady);
  const openaiUp = Boolean(d.apiStatus?.openaiReady);
  const precisionStuck = Boolean(d.apiStatus?.precisionConfigured) && !precisionUp;
  // More files may join the waiting list while an import runs.
  const adding = d.queue.items.some((i) => i.state === "loading");
  const pickerOff = adding || d.apiStatus == null || !canImport;
  const failed = Boolean(d.statusMsg && /\s\[[^\]]+ · [^\]]+\]$/.test(d.statusMsg));

  return (
    <div className={ipad ? "shell desk ipad" : "shell shell-desktop desk"}>
      <div className="atmosphere" aria-hidden />
      <header className="desk-header">
        <nav className="desk-nav" aria-label="Surface">
          <div className="desk-brand">
            <Link href="/" className="nav-home">
              Interlocuteurs
            </Link>
            <span className="desk-surface">{ipad ? "iPad" : "Ordinateur"}</span>
          </div>
          <div className="desk-links">
            <Link href={ipad ? "/parametres?from=ipad" : "/parametres?from=desktop"}>Paramètres</Link>
            <Link href="/mobile">Version téléphone</Link>
            {ipad ? <Link href="/desktop">Version ordinateur</Link> : null}
            <a href={MURMURE_LIVE_URL} target="_blank" rel="noopener noreferrer">
              Murmure · résumé
            </a>
          </div>
        </nav>
      </header>

      <main className={`desk-main${d.result ? " has-result" : ""}`}>
        <div className="desk-column">
          <section className="desk-import" aria-label="Interlocuteurs">
            <div className="desk-intro">
              <h1>Plaud → narration diarisée</h1>
              <p>
                {ipad
                  ? "Importez un export Plaud depuis Fichiers et obtenez le texte, locuteur par locuteur. Le résumé se fait dans Murmure."
                  : precisionUp
                  ? "Importez un export Plaud et obtenez le texte, locuteur par locuteur. Pipeline pyannote + Whisper, ou OpenAI en secours. Le résumé se fait dans Murmure."
                  : "Importez un export Plaud et obtenez le texte, locuteur par locuteur. OpenAI est actif ; le chemin précision (pyannote) se configure plus tard. Le résumé se fait dans Murmure."}
              </p>
            </div>

            <div
              className="desk-card desk-import-card"
              onDragOver={step ? (e) => e.preventDefault() : undefined}
              onDrop={
                step
                  ? (e) => {
                      e.preventDefault();
                      const files = Array.from(e.dataTransfer.files ?? []);
                      if (files.length && !pickerOff) void d.importPickedFiles(files, () => undefined);
                    }
                  : undefined
              }
            >
              {step ?? (
                <div
                  className={`desk-drop${dragActive ? " is-active" : ""}${d.busy ? " is-busy" : ""}`}
                  onDragEnter={(e) => {
                    e.preventDefault();
                    setDragActive(true);
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragActive(true);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragActive(false);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragActive(false);
                    const files = Array.from(e.dataTransfer.files ?? []);
                    if (files.length && !pickerOff) void d.importPickedFiles(files, () => undefined);
                  }}
                >
                  <span className="desk-drop-icon" aria-hidden>
                    <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                      <path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2" />
                    </svg>
                  </span>
                  <div className="desk-drop-copy">
                    <p className="drop-title">Import Plaud (audio)</p>
                    <p className="drop-hint">
                      {ipad
                        ? "Choisissez un ou plusieurs exports Plaud Note Pro : WAV, MP3, M4A, ALAC, FLAC… Les fichiers sans extension sont reconnus automatiquement."
                        : "Glissez-déposez un ou plusieurs exports Plaud Note Pro : WAV, MP3, M4A, ALAC, FLAC… Les fichiers .wave ou sans extension sont reconnus automatiquement."}
                    </p>
                  </div>
                  <PlaudCloudPanel
                    surface={ipad ? "ipad" : "desktop"}
                    disabled={pickerOff}
                    onProcess={(files) => void d.importPlaudFiles(files)}
                  />
                  <label className={`solid-btn file-picker-label${pickerOff ? " is-disabled" : ""}`} aria-disabled={pickerOff}>
                    {d.apiStatus == null
                      ? "Vérification…"
                      : !canImport
                        ? d.busy ? "Diarisation…" : ipad ? "OpenAI indisponible" : "Import indisponible"
                        : adding
                          ? "Ajout des fichiers…"
                          : d.busy || d.queue.active
                            ? "Ajouter des fichiers"
                            : "Choisir des fichiers audio"}
                    <input
                      key={picker.key}
                      ref={inputRef}
                      className="file-input"
                      type="file"
                      multiple
                      accept={PLAUD_FILE_ACCEPT}
                      disabled={pickerOff}
                      onChange={(e) => picker.pick(e.currentTarget, (files, clear) => d.importPickedFiles(files, clear))}
                    />
                  </label>
                </div>
              )}

              {d.busy ? (
                <ImportProgress message={d.statusMsg} remainingMs={d.remainingMs} />
              ) : d.statusMsg ? (
                <p className={`status-line desk-status${d.authSessionLost || failed ? " status-warn" : ""}`} role="status">
                  {d.statusMsg}
                </p>
              ) : null}
              <StopWork d={d} />
              <PausedImports d={d} canImport={canImport} />
              <ImportQueuePanel d={d} canImport={canImport} />
              {d.authSessionLost ? (
                <div className="auth-reconnect" role="alert">
                  <p className="auth-reconnect-copy">
                    L’app privée a renvoyé une page de connexion au lieu de JSON. Appuyez ci-dessous pour passer par la connexion Cursor, puis vous reviendrez sur {ipad ? "/ipad" : "/desktop"} — l’import reprendra tout seul si un fichier était en attente.
                  </p>
                  <button type="button" className="solid-btn auth-reconnect-btn" disabled={d.busy} onClick={() => d.reconnectSession()}>
                    Rouvrir la session Cursor
                  </button>
                </div>
              ) : null}
              {d.apiStatus && !canImport && !d.authSessionLost ? (
                <p className="status-line status-warn" role="status">
                  {d.apiStatus.setupHint || (!ipad && d.apiStatus.precisionSetupHint) || "OPENAI_API_KEY manquante — ajoutez-la dans les secrets Cursor."}
                </p>
              ) : null}
              {canImport && d.apiStatus?.stageDbReady === false && d.apiStatus.setupHint && d.statusMsg !== d.apiStatus.setupHint ? (
                <p className="status-line status-warn" role="status">
                  {d.apiStatus.setupHint}
                </p>
              ) : null}

              {ipad ? null : (
                <div className="desk-engine">
                  <fieldset className="engine-fieldset" disabled={d.busy}>
                    <legend className="engine-legend">Moteur</legend>
                    <label
                      className={`engine-option${precisionUp ? "" : " is-later"}`}
                      title={precisionUp ? "pyannote + Whisper — précision maximale" : "Chemin présent — configurez URL + token plus tard"}
                    >
                      <input type="radio" name="engine" checked={d.engine === "precision"} onChange={() => d.setEngine("precision")} />
                      Précision (pyannote)
                      {!precisionUp ? <span className="engine-later">plus tard</span> : null}
                    </label>
                    <label
                      className={`engine-option${openaiUp ? "" : " is-muted"}`}
                      title={precisionUp ? "Secours cloud" : "Moteur actif tant que le sidecar n’est pas lié"}
                    >
                      <input type="radio" name="engine" checked={d.engine === "openai"} onChange={() => d.setEngine("openai")} disabled={!openaiUp} />
                      {precisionUp ? "Secours OpenAI" : "OpenAI (actif)"}
                    </label>
                  </fieldset>

                  <details className="desk-config" open={precisionStuck || undefined}>
                    <summary>Configuration du sidecar pyannote</summary>
                    <div className="precision-config" aria-label="Sidecar précision">
                      <p className="precision-config-title">Sidecar pyannote — secrets Cursor (plus tard)</p>
                      <label className="precision-field">
                        <span>DIARIZE_PRECISION_URL</span>
                        <input type="text" readOnly tabIndex={-1} placeholder="https://… (URL publique du sidecar GPU)" defaultValue="" aria-describedby="precision-url-hint" />
                        <span id="precision-url-hint" className="precision-field-hint">
                          {d.apiStatus?.precisionUrlSet ? "Secret lié côté serveur" : "Placeholder — à lier dans Cursor Secrets"}
                        </span>
                      </label>
                      <label className="precision-field">
                        <span>DIARIZE_PRECISION_TOKEN</span>
                        <input type="password" readOnly tabIndex={-1} placeholder="même secret que le sidecar" defaultValue="" aria-describedby="precision-token-hint" />
                        <span id="precision-token-hint" className="precision-field-hint">
                          {d.apiStatus?.precisionTokenSet ? "Secret lié côté serveur" : "Placeholder — à lier dans Cursor Secrets"}
                        </span>
                      </label>
                      <p className="precision-config-note">
                        <code>HF_TOKEN</code> reste uniquement sur la machine sidecar (<code>services/interlocuteurs-precision-sidecar</code>). OpenAI fonctionne tant que ces secrets n’existent pas.
                      </p>
                      {d.apiStatus && !precisionUp ? (
                        <p className="setup-fallback" role="status">
                          {d.apiStatus.precisionSetupHint || d.apiStatus.setupHint || "OpenAI reste le secours jusqu’à configuration."}
                        </p>
                      ) : null}
                    </div>
                  </details>
                </div>
              )}
            </div>
          </section>

          {d.result ? (
            <DiarizeResultPanel
              key={d.saved.entry?.id}
              saveState={d.saved.saveState}
              saveError={d.saved.saveError}
              onRetrySave={d.saved.retrySave}
              title={d.title}
              meta={d.meta}
              result={d.result}
              markdown={d.markdown}
              showMd={d.showMd}
              busy={d.busy}
              onRename={d.onRename}
              onToggleMd={() => d.setShowMd((v) => !v)}
              onMarkdownChange={d.setMarkdown}
              onNewAudio={() => inputRef.current?.click()}
              onRedoAnalysis={() => void d.redoAnalysis()}
              redoNeedsFile={d.redoNeedsFile}
              onRedoFile={(file) => void d.redoWithFile(file)}
              compact={false}
              transcriptFirst={ipad}
              // iPad hands off to Murmure the Safari-safe way, like the phone.
              surface={ipad ? "mobile" : "desktop"}
              historyId={d.saved.entry?.id ?? null}
              onResumePart={(resume: PartResume) => {
                void d.importPickedFile(resume.file, () => undefined, {
                  speakerCount: resume.speakerCount,
                  people: resume.people,
                });
              }}
            />
          ) : null}
        </div>

        <aside className="desk-aside">
          <DiarizationHistory
            activeId={d.saved.entry?.id ?? null}
            disabled={d.busy}
            hideEngine={ipad}
            onOpen={d.reopen}
            onDeleted={(id) => {
              if (d.saved.entry?.id !== id) return;
              d.saved.clear();
              d.reportError("Diarisation supprimée de l’historique.");
            }}
          />
        </aside>

        <p className="build-chip" role="status">
          {d.apiStatus == null
            ? "Vérification du mode…"
            : ipad
              ? [openaiUp ? "OpenAI · iPad" : "OpenAI off", `build ${d.apiStatus.buildId ?? "—"}`].join(" · ")
              : [
                precisionUp ? "précision pyannote prête" : d.apiStatus.precisionConfigured ? "précision configurée · non joignable" : "précision · à configurer",
                openaiUp ? (precisionUp ? "secours OpenAI prêt" : "OpenAI actif") : null,
                `build ${d.apiStatus.buildId ?? "—"}`,
              ]
                .filter(Boolean)
                .join(" · ")}
        </p>
      </main>
    </div>
  );
}
