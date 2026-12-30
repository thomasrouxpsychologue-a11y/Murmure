"use client";

import type { useDiarize } from "../lib/use-diarize";

/** Note shown while an interrupted import carries on, or the imports waiting to be resumed. */
export function PausedImports({ d, canImport }: { d: ReturnType<typeof useDiarize>; canImport: boolean }) {
  if (d.busy) {
    return d.resumeNote ? (
      <p className="resume-note" role="status">
        {d.resumeNote}
      </p>
    ) : null;
  }
  if (d.awaiting || !d.paused.length) return null;
  return (
    <>
      {d.paused.map((p) => (
        <div key={p.uploadId} className="paused-import" role="group" aria-label="Import en pause">
          <p className="auth-reconnect-copy">
            {p.elsewhere
              ? `« ${p.title} » est en cours dans un autre onglet.`
              : p.needsFile
                ? `« ${p.title} » attend son fichier. Choisissez le même fichier pour reprendre l’envoi.`
                : `« ${p.title} » est en attente. Sa progression est gardée.`}
          </p>
          {p.elsewhere ? null : (
            <div className="paused-actions">
              {p.needsFile ? null : (
                <button type="button" className="solid-btn" disabled={!canImport} onClick={() => void d.resumeImport(p.uploadId)}>
                  Reprendre l’import
                </button>
              )}
              <button type="button" className="ghost-btn" onClick={() => d.abandonImport(p.uploadId)}>
                Abandonner
              </button>
            </div>
          )}
        </div>
      ))}
    </>
  );
}
