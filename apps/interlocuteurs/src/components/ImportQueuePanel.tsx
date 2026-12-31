"use client";

import { useState } from "react";
import type { QueueItem } from "../lib/import-queue";
import { PLAUD_FILE_ACCEPT } from "../lib/plaud-audio";
import { formatPickSize, type useDiarize } from "../lib/use-diarize";
import { useKeptPicker } from "../lib/use-kept-picker";

type D = ReturnType<typeof useDiarize>;

/** Rows drawn at once; the list itself takes any number of files. */
const PAGE = 100;

const plural = (n: number, word: string) => `${n} ${word}${n > 1 ? "s" : ""}`;

function stateOf(i: QueueItem): string {
  switch (i.state) {
    case "loading":
      return `Ajout…${i.detail ? ` ${i.detail}` : ""}`;
    case "waiting":
      return "En attente";
    case "running":
      return i.detail ? `Préparation… ${i.detail}` : "En cours";
    case "paused":
      return "Arrêté";
    case "done":
      return "Terminé";
    case "failed":
      return "Échec";
  }
}

/** Picker that adds files to the waiting list from the people step. */
export function AddToQueue({ d, disabled }: { d: D; disabled: boolean }) {
  const adding = Boolean(d.queueDraft?.loading);
  const off = disabled || adding;
  const picker = useKeptPicker();
  return (
    <div className="queue-add">
      <label className={`ghost-btn file-picker-label${off ? " is-disabled" : ""}`} aria-disabled={off}>
        {adding ? "Ajout des fichiers…" : "Ajouter d’autres fichiers"}
        <input
          key={picker.key}
          id="queue-add"
          className="file-input"
          type="file"
          multiple
          accept={PLAUD_FILE_ACCEPT}
          disabled={off}
          onChange={(e) => picker.pick(e.currentTarget, (files, clear) => d.importPickedFiles(files, clear))}
        />
      </label>
      <p className="people-hint">
        {d.queueDraft?.more
          ? `Ces réglages valent seulement pour les fichiers que vous venez d’ajouter. Ils seront traités après ceux déjà en attente.${d.queue.active ? " La suite de la file attend votre réponse." : ""}`
          : d.queueDraft
          ? "Ces réglages valent pour tous les fichiers de la liste. Ils seront traités un par un."
          : "Ajoutez autant de fichiers que vous voulez : ils attendront leur tour et seront traités un par un."}
      </p>
    </div>
  );
}

/** Files waiting to be imported, with those done or failed. */
export function ImportQueuePanel({ d, canImport }: { d: D; canImport: boolean }) {
  const [shown, setShown] = useState(PAGE);
  const { items, active, hold } = d.queue;
  if (!items.length) return null;
  const count = (...states: QueueItem["state"][]) => items.filter((i) => states.includes(i.state)).length;
  const waiting = count("waiting", "loading");
  const done = count("done");
  const failed = count("failed");
  const left = waiting + count("running", "paused");
  const current = items.find((i) => i.state === "running");
  const summary = [left ? `${plural(waiting, "fichier")} en attente` : "File d’attente terminée", done ? plural(done, "terminé") : "", failed ? plural(failed, "échec") : ""].filter(Boolean).join(" · ");
  const unstored = items.filter((i) => i.unstored).length;
  const resumeLabel = hold?.reason === "room" || hold?.reason === "offline" ? "Réessayer maintenant" : "Reprendre la file d’attente";

  return (
    <section className="import-queue" aria-label="File d’attente">
      <div className="queue-head">
        <h2>File d’attente</h2>
        <p className="queue-count" role="status">
          {summary}
        </p>
      </div>
      {current ? <p className="queue-current">En cours : {current.name}</p> : null}
      {hold && !d.queueDraft ? (
        <p className="queue-hold" role="alert">
          {hold.message}
        </p>
      ) : null}
      {d.queueDraft ? null : (
        <div className="queue-actions">
          {!active && (left || hold) ? (
            <button type="button" id="queue-start" className="solid-btn" disabled={!canImport || d.busy} onClick={d.startQueue}>
              {resumeLabel}
            </button>
          ) : null}
          {active || d.busy ? (
            <button type="button" id="queue-stop" className="stop-btn" onClick={d.stopWork}>
              Arrêter
            </button>
          ) : null}
          {items.some((i) => i.state !== "running") ? (
            <button type="button" className="ghost-btn" onClick={d.clearQueue}>
              {left ? "Vider la liste" : "Effacer la liste"}
            </button>
          ) : null}
        </div>
      )}
      {unstored ? (
        <p className="queue-hold queue-unstored" role="status">
          Pas assez d’espace de stockage sur cet appareil : {unstored > 1 ? `${unstored} fichiers attendent` : "1 fichier attend"} sans copie. Gardez cette page ouverte jusqu’à la fin de l’import.
        </p>
      ) : null}
      {left ? <p className="people-hint">Un fichier à la fois. Gardez cette page ouverte pendant le traitement ; chaque résultat rejoint l’historique.</p> : null}
      <ol className="queue-list">
        {items.slice(0, shown).map((i) => (
          <li key={i.id} className={`queue-item is-${i.state}`}>
            <div className="queue-item-copy">
              <span className="queue-name">{i.name}</span>
              <span className="queue-meta">
                <span className="queue-state">{stateOf(i)}</span> · {formatPickSize(i.size)}
                {i.people && i.state !== "done" ? ` · ${i.people}` : ""}
                {d.queueDraft?.more && i.draft ? " · nouveau" : ""}
              </span>
              {i.state === "failed" && i.detail ? <span className="queue-error">{i.detail}</span> : null}
            </div>
            <div className="queue-item-actions">
              {i.state === "done" && i.uploadId ? (
                <button type="button" className="people-link" disabled={d.busy} aria-label={`Ouvrir ${i.name}`} onClick={() => void d.reopen(i.uploadId!)}>
                  Ouvrir
                </button>
              ) : null}
              {i.state === "paused" && i.uploadId ? (
                <>
                  <button type="button" className="people-link" disabled={!canImport || d.busy} aria-label={`Reprendre ${i.name}`} onClick={() => void d.resumeImport(i.uploadId!)}>
                    Reprendre
                  </button>
                  <button type="button" className="people-link" aria-label={`Abandonner ${i.name}`} onClick={() => d.abandonQueued(i.id)}>
                    Abandonner
                  </button>
                </>
              ) : null}
              {i.retryable ? (
                <button type="button" className="people-link" disabled={!canImport} aria-label={`Réessayer ${i.name}`} onClick={() => d.retryQueued(i.id)}>
                  Réessayer
                </button>
              ) : null}
              {i.state !== "running" ? (
                <button type="button" className="people-link" aria-label={`Retirer ${i.name}`} onClick={() => d.removeQueued(i.id)}>
                  Retirer
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
      {items.length > shown ? (
        <button type="button" className="ghost-btn" onClick={() => setShown((n) => n + PAGE)}>
          Afficher la suite ({items.length - shown})
        </button>
      ) : null}
    </section>
  );
}
