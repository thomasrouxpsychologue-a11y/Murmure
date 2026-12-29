"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { MAX_SPEAKER_COUNT, MAX_VOCABULARY_CHARS } from "../lib/import-options";
import { formatRemaining } from "../lib/import-eta";
import { MURMURE_LIVE_URL } from "../lib/murmure-link";
import { PLAUD_FILE_ACCEPT } from "../lib/plaud-audio";
import { useDiarize, type Engine } from "../lib/use-diarize";
import { DiarizationHistory } from "./DiarizationHistory";
import { DiarizeResultPanel } from "./DiarizeResultPanel";

export type DiarizeSurface = "mobile" | "desktop";

type Props = {
  surface: DiarizeSurface;
};

export function DiarizeApp({ surface }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const isMobile = surface === "mobile";
  // Phone: OpenAI only. Desktop: OpenAI until sidecar secrets exist.
  const d = useDiarize("openai", { lockOpenAi: isMobile });

  function onPick(files: FileList | null) {
    const file = files?.[0];
    if (!file || d.busy) return;
    void d.runDiarize(file);
  }

  /**
   * iOS Safari invalidates `input.files[0]` as soon as `value` is cleared.
   * Byte-copy first, then clear — otherwise import flashes and diarize reads empty.
   */
  function onFileInputChange(input: HTMLInputElement) {
    const file = input.files?.[0];
    if (!file) return;
    void d.importPickedFile(file, () => {
      input.value = "";
    });
  }

  const precisionUp = Boolean(d.apiStatus?.precisionReady);
  const openaiUp = Boolean(d.apiStatus?.openaiReady);
  // Phone is OpenAI-locked: never unlock import via a precision status bit.
  // Also block while the private Cursor session is lost (HTML gate).
  const canImport =
    !d.authSessionLost && (isMobile ? openaiUp : openaiUp || precisionUp);

  return (
    <div className={`shell shell-${surface}`}>
      <div className="atmosphere" aria-hidden />
      <main className={`main main-${surface}`}>
        <nav className="surface-nav" aria-label="Surface">
          <Link href="/" className="nav-home">
            Interlocuteurs
          </Link>
          <span className="nav-sep" aria-hidden>
            /
          </span>
          <span className="nav-current">
            {isMobile ? "Téléphone" : "Ordinateur"}
          </span>
          <Link
            href={isMobile ? "/desktop" : "/mobile"}
            className="nav-switch"
          >
            {isMobile ? "Version bureau" : "Version téléphone"}
          </Link>
          <a
            href={MURMURE_LIVE_URL}
            className="nav-switch nav-sister"
            target="_blank"
            rel="noopener noreferrer"
          >
            Murmure · résumé
          </a>
        </nav>

        <section
          className={`hero hero-${surface}`}
          aria-label="Interlocuteurs"
        >
          <div className="hero-copy">
            <p className="brand">Interlocuteurs</p>
            <h1 className="headline">
              {isMobile
                ? "Import Plaud → narration"
                : "Plaud → narration diarisée"}
            </h1>
            <p className="lede">
              {isMobile
                ? "Importez un audio Plaud depuis Fichiers (WAV, MP3, M4A, ALAC, FLAC…). Envoi par morceaux sans décodage lourd Safari — diarisation OpenAI, texte seul. Résumé : Murmure."
                : precisionUp
                  ? "Glissez un export Plaud (tous formats audio courants). Pipeline pyannote + Whisper — ou OpenAI en secours. Résumé dans Murmure."
                  : "Glissez un export Plaud (WAV, MP3, M4A, ALAC, FLAC…). OpenAI actif ; le chemin précision (pyannote) se configure plus tard. Résumé dans Murmure."}
            </p>
          </div>

          <div
            className={`dropzone dropzone-${surface}${dragActive ? " is-active" : ""}${d.busy ? " is-busy" : ""}`}
            onDragEnter={
              isMobile
                ? undefined
                : (e) => {
                    e.preventDefault();
                    setDragActive(true);
                  }
            }
            onDragOver={
              isMobile
                ? undefined
                : (e) => {
                    e.preventDefault();
                    setDragActive(true);
                  }
            }
            onDragLeave={isMobile ? undefined : () => setDragActive(false)}
            onDrop={
              isMobile
                ? undefined
                : (e) => {
                    e.preventDefault();
                    setDragActive(false);
                    onPick(e.dataTransfer.files);
                  }
            }
          >
            <p className="drop-title">Import Plaud (audio)</p>
            <p className="drop-hint">
              {isMobile
                ? "Choisissez un export Plaud (WAV, MP3, M4A, AAC, ALAC, FLAC, OGG, CAF, WEBM…). Sans type MIME (iOS) : détection automatique + conversion serveur."
                : "Glissez-déposez un export Plaud Note Pro (tous formats audio courants). .wave / sans extension / octet-stream : détection automatique."}
            </p>
            <p className="plaud-badge" role="note">
              Diarisation · Plaud → texte
            </p>

            {!isMobile ? (
              <>
                <fieldset className="engine-fieldset" disabled={d.busy}>
                  <legend className="engine-legend">Moteur</legend>
                  <label
                    className={`engine-option${precisionUp ? "" : " is-later"}`}
                    title={
                      precisionUp
                        ? "pyannote + Whisper — précision maximale"
                        : "Chemin présent — configurez URL + token plus tard"
                    }
                  >
                    <input
                      type="radio"
                      name="engine"
                      checked={d.engine === "precision"}
                      onChange={() => d.setEngine("precision")}
                    />
                    Précision (pyannote)
                    {!precisionUp ? (
                      <span className="engine-later"> · plus tard</span>
                    ) : null}
                  </label>
                  <label
                    className={`engine-option${openaiUp ? "" : " is-muted"}`}
                    title={
                      precisionUp
                        ? "Secours cloud"
                        : "Moteur actif tant que le sidecar n’est pas lié"
                    }
                  >
                    <input
                      type="radio"
                      name="engine"
                      checked={d.engine === "openai"}
                      onChange={() => d.setEngine("openai" as Engine)}
                      disabled={!openaiUp}
                    />
                    {precisionUp ? "Secours OpenAI" : "OpenAI (actif)"}
                  </label>
                </fieldset>

                <div className="precision-config" aria-label="Sidecar précision">
                  <p className="precision-config-title">
                    Sidecar pyannote — secrets Cursor (plus tard)
                  </p>
                  <label className="precision-field">
                    <span>DIARIZE_PRECISION_URL</span>
                    <input
                      type="text"
                      readOnly
                      tabIndex={-1}
                      placeholder="https://… (URL publique du sidecar GPU)"
                      defaultValue=""
                      aria-describedby="precision-url-hint"
                    />
                    <span id="precision-url-hint" className="precision-field-hint">
                      {d.apiStatus?.precisionUrlSet
                        ? "Secret lié côté serveur"
                        : "Placeholder — à lier dans Cursor Secrets"}
                    </span>
                  </label>
                  <label className="precision-field">
                    <span>DIARIZE_PRECISION_TOKEN</span>
                    <input
                      type="password"
                      readOnly
                      tabIndex={-1}
                      placeholder="même secret que le sidecar"
                      defaultValue=""
                      aria-describedby="precision-token-hint"
                    />
                    <span
                      id="precision-token-hint"
                      className="precision-field-hint"
                    >
                      {d.apiStatus?.precisionTokenSet
                        ? "Secret lié côté serveur"
                        : "Placeholder — à lier dans Cursor Secrets"}
                    </span>
                  </label>
                  <p className="precision-config-note">
                    <code>HF_TOKEN</code> reste uniquement sur la machine
                    sidecar (<code>services/interlocuteurs-precision-sidecar</code>
                    ). OpenAI fonctionne tant que ces secrets n’existent pas.
                  </p>
                  {d.apiStatus && !precisionUp ? (
                    <p className="setup-fallback" role="status">
                      {d.apiStatus.precisionSetupHint ||
                        d.apiStatus.setupHint ||
                        "OpenAI reste le secours jusqu’à configuration."}
                    </p>
                  ) : null}
                </div>
              </>
            ) : null}

            <fieldset className="import-options" disabled={d.busy}>
              <legend className="engine-legend">Options (facultatif)</legend>
              <label className="import-option">
                <span>Nombre de locuteurs</span>
                <select
                  id="speaker-count"
                  value={d.speakerCount}
                  onChange={(e) => d.setSpeakerCount(e.target.value)}
                >
                  <option value="">Automatique</option>
                  {Array.from({ length: MAX_SPEAKER_COUNT }, (_, i) => (
                    <option key={i + 1} value={String(i + 1)}>
                      {i + 1}
                    </option>
                  ))}
                </select>
              </label>
              <label className="import-option import-option-wide">
                <span>Vocabulaire : noms et mots fréquents</span>
                <input
                  id="vocabulary"
                  type="text"
                  value={d.vocabulary}
                  maxLength={MAX_VOCABULARY_CHARS}
                  placeholder="Ex. Camille, EMDR, supervision"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  enterKeyHint="done"
                  onChange={(e) => d.setVocabulary(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                  }}
                />
              </label>
            </fieldset>

            <div className="cta-row">
              {/*
                Label→input (not only button.click) — more reliable on iOS Safari
                when the programmatic picker gesture is lost after async work.
              */}
              <label
                className={`solid-btn file-picker-label${
                  d.busy || d.apiStatus == null || !canImport ? " is-disabled" : ""
                }`}
                aria-disabled={d.busy || d.apiStatus == null || !canImport}
              >
                {d.busy
                  ? "Diarisation…"
                  : d.apiStatus == null
                    ? "Vérification…"
                    : !canImport
                      ? isMobile
                        ? "OpenAI indisponible"
                        : "Import indisponible"
                      : isMobile
                        ? "Importer audio Plaud"
                        : "Choisir un fichier audio"}
                <input
                  ref={inputRef}
                  className="file-input"
                  type="file"
                  accept={PLAUD_FILE_ACCEPT}
                  disabled={d.busy || d.apiStatus == null || !canImport}
                  onChange={(e) => {
                    void onFileInputChange(e.target);
                  }}
                />
              </label>
            </div>
            {d.busy ? (
              <div className="progress-pulse" aria-hidden>
                <span />
              </div>
            ) : null}
            {d.busy && d.resumeNote ? (
              <p className="status-line resume-note" role="status">
                {d.resumeNote}
              </p>
            ) : null}
            {d.statusMsg ? (
              <p
                className={`status-line${d.authSessionLost ? " status-warn" : ""}`}
                role="status"
              >
                {d.statusMsg}
                {d.busy && d.remainingMs ? (
                  <span className="remaining-time">· {formatRemaining(d.remainingMs)}</span>
                ) : null}
              </p>
            ) : null}
            {d.paused && !d.busy ? (
              <div className="paused-import" role="group" aria-label="Import en pause">
                <p className="auth-reconnect-copy">
                  « {d.paused.title} » est en attente. Choisir un autre fichier l’abandonne.
                </p>
                <div className="cta-row">
                  {d.paused.needsFile ? null : (
                    <button type="button" className="solid-btn" disabled={!canImport} onClick={() => void d.resumeImport()}>
                      Reprendre l’import
                    </button>
                  )}
                  <button type="button" className="ghost-btn" onClick={d.abandonImport}>
                    Abandonner
                  </button>
                </div>
              </div>
            ) : null}
            {d.authSessionLost ? (
              <div className="auth-reconnect" role="alert">
                <p className="auth-reconnect-copy">
                  L’app privée a renvoyé une page de connexion au lieu de JSON.
                  Appuyez ci-dessous pour passer par la connexion Cursor, puis
                  vous reviendrez sur {isMobile ? "/mobile" : "/desktop"} — l’import reprendra tout seul si un
                  fichier était en attente.
                </p>
                <button
                  type="button"
                  className="solid-btn auth-reconnect-btn"
                  disabled={d.busy}
                  onClick={() => d.reconnectSession()}
                >
                  Rouvrir la session Cursor
                </button>
              </div>
            ) : null}
            {d.apiStatus && !canImport && !d.authSessionLost ? (
              <p className="status-line status-warn" role="status">
                {isMobile
                  ? d.apiStatus.setupHint ||
                    "OPENAI_API_KEY manquante — ajoutez-la dans les secrets Cursor."
                  : d.apiStatus.setupHint ||
                    d.apiStatus.precisionSetupHint ||
                    "OPENAI_API_KEY manquante — ajoutez-la dans les secrets Cursor."}
              </p>
            ) : null}
            {canImport &&
            d.apiStatus?.stageDbReady === false &&
            d.apiStatus.setupHint &&
            d.statusMsg !== d.apiStatus.setupHint ? (
              <p className="status-line status-warn" role="status">
                {d.apiStatus.setupHint}
              </p>
            ) : null}
            {isMobile && openaiUp && !d.authSessionLost && d.apiStatus?.stageDbBackend !== "none" ? (
              <p className="phone-ready" role="status">
                Prêt sur téléphone — OpenAI · import Plaud · narration texte.
              </p>
            ) : null}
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
            compact={isMobile}
            surface={surface}
          />
        ) : null}

        <DiarizationHistory
          activeId={d.saved.entry?.id ?? null}
          disabled={d.busy}
          hideEngine={isMobile}
          onOpen={d.reopen}
          onDeleted={(id) => {
            if (d.saved.entry?.id !== id) return;
            d.saved.clear();
            d.reportError("Diarisation supprimée de l’historique.");
          }}
        />

        <p className="build-chip" role="status">
          {d.apiStatus == null
            ? "Vérification du mode…"
            : isMobile
              ? [
                  d.apiStatus.openaiReady ? "OpenAI · téléphone" : "OpenAI off",
                  `build ${d.apiStatus.buildId ?? "—"}`,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : [
                  d.apiStatus.precisionReady
                    ? "précision pyannote prête"
                    : d.apiStatus.precisionConfigured
                      ? "précision configurée · non joignable"
                      : "précision · à configurer",
                  d.apiStatus.openaiReady
                    ? d.apiStatus.precisionReady
                      ? "secours OpenAI prêt"
                      : "OpenAI actif"
                    : null,
                  `build ${d.apiStatus.buildId ?? "—"}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
        </p>
        {isMobile ? (
          <p className="install-tip">
            Écran verrouillé : iOS met l’import en pause, puis il reprend tout
            seul au déverrouillage. iPhone : ouvrez toujours Interlocuteurs <strong>depuis Cursor</strong>{" "}
            (pas un vieux favori). L’icône écran d’accueil peut perdre la session
            privée — en cas d’erreur HTML, « Rouvrir la session Cursor ».
          </p>
        ) : null}
      </main>
    </div>
  );
}
