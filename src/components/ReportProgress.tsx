"use client";

import { progressLabel, type LongProgress } from "../lib/long-report";

/** Progress of a report written in steps. */
export function ReportProgress({ progress, onCancel }: { progress: LongProgress; onCancel?: () => void }) {
  return (
    <div className="report-progress">
      <p className="report-progress-label" role="status">
        {progressLabel(progress)}
      </p>
      <progress max={100} value={Math.round(progress.share * 100)} aria-label="Avancement de la rédaction" />
      <p className="report-progress-hint">Le texte entier est lu par étapes. Gardez cette page ouverte.</p>
      {onCancel ? (
        <button type="button" className="ghost-btn" onClick={onCancel}>
          Annuler la rédaction
        </button>
      ) : null}
    </div>
  );
}
