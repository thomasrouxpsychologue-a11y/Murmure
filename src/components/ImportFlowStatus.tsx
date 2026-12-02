"use client";

export type ImportPhase =
  | { kind: "idle" }
  | { kind: "file_ok"; fileName: string }
  | { kind: "verify"; fileName: string; note?: string }
  | {
      kind: "transcribe";
      fileName: string;
      part?: number;
      parts?: number;
      chunking?: boolean;
      /** Waiting for screen unlock / tab foreground — not an error. */
      background?: boolean;
      note?: string;
    }
  | { kind: "write"; fileName: string; planLabel?: string }
  | {
      kind: "done";
      fileName: string;
      demo?: boolean;
      chunked?: boolean;
      parts?: number;
      reportLabel?: string;
    }
  | { kind: "error"; fileName?: string; reason: string };

type Props = {
  phase: ImportPhase;
};

const STEPS = [
  { id: "file_ok", label: "Fichier" },
  { id: "transcribe", label: "Texte brut" },
  { id: "write", label: "Rédaction" },
  { id: "done", label: "Résultat" },
] as const;

function uiStepIndex(phase: ImportPhase): number {
  switch (phase.kind) {
    case "idle":
      return -1;
    case "file_ok":
    case "verify":
      return 0;
    case "transcribe":
      return 1;
    case "write":
      return 2;
    case "done":
      return 3;
    case "error":
      return 1;
  }
}

function stepState(
  phase: ImportPhase,
  id: (typeof STEPS)[number]["id"],
): "todo" | "active" | "done" | "error" {
  if (phase.kind === "idle") return "todo";
  const thisIdx = STEPS.findIndex((s) => s.id === id);
  if (phase.kind === "error") {
    if (id === "file_ok" && phase.fileName) return "done";
    return id === "transcribe" ? "error" : "todo";
  }
  if (phase.kind === "done") return "done";
  const uiIdx = uiStepIndex(phase);
  if (thisIdx < uiIdx) return "done";
  if (thisIdx === uiIdx) return "active";
  return "todo";
}

export function ImportFlowStatus({ phase }: Props) {
  if (phase.kind === "idle") return null;

  const tone =
    phase.kind === "error"
      ? "is-error"
      : phase.kind === "done"
        ? "is-done"
        : phase.kind === "file_ok"
          ? "is-ok"
          : "is-progress";

  let headline = "";
  let detail: string | null = null;
  switch (phase.kind) {
    case "file_ok":
      headline = "Fichier accepté";
      detail = phase.fileName;
      break;
    case "verify":
      headline = phase.note
        ? "Préparation du fichier…"
        : "Vérification du fichier…";
      detail = phase.note || phase.fileName;
      break;
    case "transcribe":
      if (phase.background) {
        headline = "En pause — reprise automatique";
        detail =
          phase.note ||
          "Écran verrouillé ou onglet en arrière-plan. La transcription reprendra sans erreur à la réouverture.";
      } else if (phase.parts && phase.parts > 1 && phase.part) {
        headline = `Texte brut — partie ${phase.part} / ${phase.parts}`;
        detail =
          phase.note ||
          "Retranscription Whisper : le texte brut sera ensuite envoyé à ChatGPT.";
      } else if (phase.chunking) {
        headline = "Retranscription en cours…";
        detail =
          phase.note ||
          "Découpage automatique, puis reconstitution du texte brut.";
      } else {
        headline = "Retranscription → texte brut…";
        detail =
          phase.note ||
          "Whisper produit le texte brut — ensuite ChatGPT rédige selon le plan.";
      }
      break;
    case "write":
      headline = phase.planLabel
        ? `Rédaction « ${phase.planLabel} »…`
        : "Rédaction ChatGPT…";
      detail =
        "Le texte brut est envoyé à ChatGPT, qui rédige selon le plan choisi.";
      break;
    case "done":
      headline = phase.demo
        ? "Résultat proposé (mode démo)"
        : phase.reportLabel
          ? `Résultat proposé — ${phase.reportLabel}`
          : "Résultat proposé";
      detail =
        phase.chunked && phase.parts && phase.parts > 1
          ? `${phase.fileName} — texte brut reconstitué (${phase.parts} parties), puis rédaction.`
          : `${phase.fileName} — Murmure propose le compte rendu ci-dessous.`;
      break;
    case "error":
      headline = "Échec de l’import";
      detail = phase.reason;
      break;
  }

  return (
    <div className={`import-flow ${tone}`} role="status" aria-live="polite">
      <ol className="import-flow-steps">
        {STEPS.map((s) => {
          const st = stepState(phase, s.id);
          return (
            <li key={s.id} className={`import-flow-step is-${st}`}>
              <span className="import-flow-dot" aria-hidden />
              <span>{s.label}</span>
            </li>
          );
        })}
      </ol>
      <p className="import-flow-title">{headline}</p>
      {detail ? <p className="import-flow-detail">{detail}</p> : null}
    </div>
  );
}
