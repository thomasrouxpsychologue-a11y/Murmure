"use client";

/** Exact Murmure pipeline — no parasitic steps. */
export type PipelineStepId =
  | "file"
  | "raw"
  | "plan"
  | "docx"
  | "save";

export type ImportPhase =
  | { kind: "idle" }
  | { kind: "file"; fileName: string }
  | {
      kind: "raw";
      fileName: string;
      /** Transcription in progress */
      progress?: boolean;
      part?: number;
      parts?: number;
      background?: boolean;
      note?: string;
      /** Raw text ready to show */
      transcript?: string;
    }
  | { kind: "plan"; fileName: string; transcript: string }
  | {
      kind: "docx";
      fileName: string;
      planLabel: string;
      writing?: boolean;
    }
  | { kind: "save"; fileName: string; planLabel: string }
  | { kind: "done"; fileName: string; planLabel?: string }
  | { kind: "error"; fileName?: string; reason: string };

type Props = {
  phase: ImportPhase;
  completedNotice?: string | null;
};

const STEPS: { id: PipelineStepId; label: string }[] = [
  { id: "file", label: "1. Fichier" },
  { id: "raw", label: "2. Texte brut" },
  { id: "plan", label: "3. Plan" },
  { id: "docx", label: "4. Document" },
  { id: "save", label: "5. Validation" },
];

function activeStep(phase: ImportPhase): number {
  switch (phase.kind) {
    case "idle":
      return -1;
    case "file":
      return 0;
    case "raw":
      return 1;
    case "plan":
      return 2;
    case "docx":
      return 3;
    case "save":
      return 4;
    case "done":
      return 5;
    case "error":
      return 1;
  }
}

function stepState(
  phase: ImportPhase,
  idx: number,
): "todo" | "active" | "done" | "error" {
  if (phase.kind === "idle") return "todo";
  if (phase.kind === "error") {
    return idx === 0 ? "done" : idx === 1 ? "error" : "todo";
  }
  if (phase.kind === "done") return "done";
  const cur = activeStep(phase);
  if (idx < cur) return "done";
  if (idx === cur) return "active";
  return "todo";
}

export function ImportFlowStatus({ phase, completedNotice }: Props) {
  if (phase.kind === "idle" && !completedNotice) return null;

  const tone =
    phase.kind === "error"
      ? "is-error"
      : phase.kind === "done"
        ? "is-done"
        : phase.kind === "file"
          ? "is-ok"
          : "is-progress";

  let headline = "";
  let detail: string | null = null;
  switch (phase.kind) {
    case "idle":
      break;
    case "file":
      headline = "1 — Fichier choisi";
      detail = phase.fileName;
      break;
    case "raw":
      if (phase.background) {
        headline = "2 — Pause (reprise auto)";
        detail = phase.note || "Écran verrouillé — la retranscription reprendra.";
      } else if (phase.progress) {
        headline =
          phase.parts && phase.part
            ? `2 — Retranscription ${phase.part}/${phase.parts}`
            : "2 — Retranscription brute…";
        detail = phase.note || "Production du texte brut (Whisper).";
      } else {
        headline = "2 — Texte brut prêt";
        detail = "Étape terminée. Choisissez ensuite le plan.";
      }
      break;
    case "plan":
      headline = "3 — Choix du plan";
      detail = "Sélectionnez le modèle de compte rendu, puis lancez la rédaction.";
      break;
    case "docx":
      headline = phase.writing
        ? `4 — Rédaction « ${phase.planLabel} »…`
        : `4 — Affichage du document (« ${phase.planLabel} »)`;
      detail = phase.writing
        ? "ChatGPT rédige selon le plan choisi…"
        : "Relisez le document (aperçu Word). Puis validez.";
      break;
    case "save":
      headline = "5 — Validation et enregistrement";
      detail = "Confirmez pour enregistrer dans le journal.";
      break;
    case "done":
      headline = "Enregistré";
      detail = phase.planLabel
        ? `${phase.fileName} — ${phase.planLabel}`
        : phase.fileName;
      break;
    case "error":
      headline = "Échec";
      detail = phase.reason;
      break;
  }

  return (
    <div className={`import-flow ${tone}`} role="status" aria-live="polite">
      {phase.kind !== "idle" ? (
        <ol className="import-flow-steps">
          {STEPS.map((s, idx) => {
            const st = stepState(phase, idx);
            return (
              <li key={s.id} className={`import-flow-step is-${st}`}>
                <span className="import-flow-dot" aria-hidden />
                <span>{s.label}</span>
              </li>
            );
          })}
        </ol>
      ) : null}
      {completedNotice ? (
        <p className="step-complete-toast" role="status" aria-live="assertive">
          {completedNotice}
        </p>
      ) : null}
      {headline ? <p className="import-flow-title">{headline}</p> : null}
      {detail ? <p className="import-flow-detail">{detail}</p> : null}
    </div>
  );
}
