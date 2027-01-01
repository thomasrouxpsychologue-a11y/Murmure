"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { hasPendingPiece, takePendingPiece, takePendingResume } from "../lib/cut-handoff";
import { bindSourceFile } from "../lib/source-audio";
import type { PartResume } from "./SessionAudioParts";
import { MAX_VOCABULARY_CHARS } from "../lib/import-options";
import { formatRemaining } from "../lib/import-eta";
import { MURMURE_LIVE_URL } from "../lib/murmure-link";
import { PLAUD_FILE_ACCEPT } from "../lib/plaud-audio";
import { useDiarize } from "../lib/use-diarize";
import { useKeptPicker } from "../lib/use-kept-picker";
import { DesktopLayout } from "./DesktopLayout";
import { DiarizationHistory } from "./DiarizationHistory";
import { DiarizeResultPanel } from "./DiarizeResultPanel";
import { AddToQueue, ImportQueuePanel } from "./ImportQueuePanel";
import { PausedImports } from "./PausedImports";
import { PeopleStep } from "./PeopleStep";
import { PlaudCloudPanel } from "./PlaudCloudPanel";

export type DiarizeSurface = "mobile" | "ipad" | "desktop";

type Props = {
  surface: DiarizeSurface;
};

export function DiarizeApp({ surface }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const isMobile = surface === "mobile";
  const isIpad = surface === "ipad";
  // Phone and iPad: OpenAI only. Desktop: OpenAI until sidecar secrets exist.
  const openAiOnly = isMobile || isIpad;
  const d = useDiarize("openai", { lockOpenAi: openAiOnly, returnPath: `/${surface}` });

  /**
   * iOS Safari invalidates `input.files[0]` as soon as `value` is cleared.
   * Byte-copy first, then clear — otherwise import flashes and diarize reads empty.
   */
  const picker = useKeptPicker();
  function onFileInputChange(input: HTMLInputElement) {
    picker.pick(input, (files, clear) => d.importPickedFiles(files, clear));
  }

  // A piece sent from /decoupe goes through the same import, people step included, as a picked file.
  const { apiStatus, importPickedFile } = d;
  useEffect(() => {
    if (!apiStatus || !hasPendingPiece()) return;
    const file = takePendingPiece();
    const hint = takePendingResume();
    if (file) void importPickedFile(file, () => undefined, hint);
  }, [apiStatus, importPickedFile]);

  const historyId = d.saved.entry?.id ?? null;
  useEffect(() => {
    if (historyId) void bindSourceFile(historyId);
  }, [historyId]);

  const resumePart = (resume: PartResume) => {
    void d.importPickedFile(resume.file, () => undefined, { speakerCount: resume.speakerCount, people: resume.people });
  };

  const precisionUp = Boolean(d.apiStatus?.precisionReady);
  const openaiUp = Boolean(d.apiStatus?.openaiReady);
  // Phone and iPad are OpenAI-locked: never unlock import via a precision status bit.
  // Also block while the private Cursor session is lost (HTML gate).
  const canImport =
    !d.authSessionLost && (openAiOnly ? openaiUp : openaiUp || precisionUp);

  // More files may join the waiting list while an import runs.
  const adding = d.queue.items.some((i) => i.state === "loading");
  const pickerOff = adding || d.apiStatus == null || !canImport;

  const options = (
    <div className="import-options">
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
    </div>
  );
  const step = d.awaiting ? (
    <PeopleStep
      file={d.awaiting}
      disabled={!canImport || d.queueDraft?.count === 0}
      extra={
        <>
          {options}
          <AddToQueue d={d} disabled={!canImport} />
        </>
      }
      autoFocus={surface === "desktop"}
      proposal={d.proposal}
      initialCount={d.resumeHint?.speakerCount}
      initialPeople={d.resumeHint?.people}
      lockCount={Boolean(d.resumeHint)}
      onStart={(choice) => void d.startImport(choice)}
      onSkip={() => void d.startImport()}
      onCancel={d.cancelImport}
    />
  ) : null;

  if (!isMobile) return <DesktopLayout d={d} canImport={canImport} step={step} ipad={isIpad} />;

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
          <Link href="/parametres?from=mobile" className="nav-switch">
            Paramètres
          </Link>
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
              Import Plaud → narration
            </h1>
            <p className="lede">
              Importez un audio Plaud depuis Fichiers (WAV, MP3, M4A, ALAC, FLAC…). Envoi par morceaux sans décodage lourd Safari — diarisation OpenAI, texte seul. Résumé : Murmure.
            </p>
          </div>

          <div className={`dropzone dropzone-${surface}${d.busy ? " is-busy" : ""}${step ? " has-step" : ""}`}>
            {step ?? (
              <>
              <p className="drop-title">Import Plaud (audio)</p>
              <p className="drop-hint">
                Choisissez un ou plusieurs exports Plaud (WAV, MP3, M4A, AAC, ALAC, FLAC, OGG, CAF, WEBM…). Sans type MIME (iOS) : détection automatique + conversion serveur.
              </p>
              <p className="plaud-badge" role="note">
                Diarisation · Plaud → texte
              </p>

              <PlaudCloudPanel
                surface="mobile"
                disabled={pickerOff}
                onProcess={(files) => void d.importPlaudFiles(files)}
              />

              <div className="cta-row">
                {/*
                  Label→input (not only button.click) — more reliable on iOS Safari
                  when the programmatic picker gesture is lost after async work.
                */}
                <label
                  className={`solid-btn file-picker-label${
                    pickerOff ? " is-disabled" : ""
                  }`}
                  aria-disabled={pickerOff}
                >
                  {d.apiStatus == null
                    ? "Vérification…"
                    : !canImport
                      ? d.busy ? "Diarisation…" : "OpenAI indisponible"
                      : adding
                        ? "Ajout des fichiers…"
                        : d.busy || d.queue.active
                          ? "Ajouter des fichiers"
                          : "Importer audio Plaud"}
                  <input
                    key={picker.key}
                    ref={inputRef}
                    className="file-input"
                    type="file"
                    multiple
                    accept={PLAUD_FILE_ACCEPT}
                    disabled={pickerOff}
                    onChange={(e) => {
                      void onFileInputChange(e.target);
                    }}
                  />
                </label>
              </div>
              </>
            )}
            {d.busy ? (
              <div className="progress-pulse" aria-hidden>
                <span />
              </div>
            ) : null}
            {d.canStop ? (
              <div className="stop-row">
                <button type="button" id="stop-work" className="stop-btn" onClick={d.stopWork}>
                  Arrêter
                </button>
              </div>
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
            <PausedImports d={d} canImport={canImport} />
            <ImportQueuePanel d={d} canImport={canImport} />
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
                {d.apiStatus.setupHint ||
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
            {isMobile && !step && openaiUp && !d.authSessionLost && d.apiStatus?.stageDbBackend !== "none" ? (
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
            onRedoAnalysis={() => void d.redoAnalysis()}
            redoNeedsFile={d.redoNeedsFile}
            onRedoFile={(file) => void d.redoWithFile(file)}
            compact={isMobile}
            surface={surface}
            historyId={historyId}
            onResumePart={resumePart}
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
            : [
                d.apiStatus.openaiReady ? "OpenAI · téléphone" : "OpenAI off",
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
