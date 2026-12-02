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
  | { kind: "summary"; fileName: string }
  | {
      kind: "done";
      fileName: string;
      demo?: boolean;
      chunked?: boolean;
      parts?: number;
    }
  | { kind: "error"; fileName?: string; reason: string };

type Props = {
  phase: ImportPhase;
};

const STEPS = [
  { id: "file_ok", label: "Fichier" },
  { id: "verify", label: "Vérification" },
  { id: "transcribe", label: "Transcription" },
] as const;

function stepState(
  phase: ImportPhase,
  id: (typeof STEPS)[number]["id"],
): "todo" | "active" | "done" | "error" {
  if (phase.kind === "idle") return "todo";
  if (phase.kind === "error") {
    if (id === "file_ok" && phase.fileName) return "done";
    if (id === "verify" && phase.fileName) return "done";
    return id === "transcribe" ? "error" : "todo";
  }
  const order = ["file_ok", "verify", "transcribe", "summary", "done"] as const;
  const idx = order.indexOf(
    phase.kind === "summary" || phase.kind === "done" ? "transcribe" : phase.kind,
  );
  const stepIdx = order.indexOf(id);
  if (phase.kind === "done" || phase.kind === "summary") {
    return "done";
  }
  if (stepIdx < idx) return "done";
  if (stepIdx === idx) return "active";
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
        headline = `Transcription — partie ${phase.part} / ${phase.parts}`;
        detail =
          phase.note ||
          "Fichier volumineux : chaque partie est transcrite, puis le texte est reconstitué.";
      } else if (phase.chunking) {
        headline = "Transcription en cours…";
        detail =
          phase.note ||
          "Fichier volumineux : découpage automatique, puis reconstitution du texte.";
      } else {
        headline = "Transcription en cours…";
        detail =
          phase.note || "Envoi à Whisper — cela peut prendre une minute.";
      }
      break;
    case "summary":
      headline = "Résumé en cours…";
      detail = phase.fileName;
      break;
    case "done":
      headline = phase.demo ? "Note créée (mode démo)" : "Transcription terminée";
      detail =
        phase.chunked && phase.parts && phase.parts > 1
          ? `${phase.fileName} — texte reconstitué depuis ${phase.parts} parties.`
          : phase.fileName;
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
