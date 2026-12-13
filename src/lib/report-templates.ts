/**
 * Three Markdown report models for Murmure (FR).
 */

export type ReportKind = "seance" | "reunion" | "dipole";

export type ReportTemplate = {
  kind: ReportKind;
  label: string;
  shortLabel: string;
  description: string;
  /** H2 section titles in order — the LLM must fill each. */
  sections: string[];
  /** Extra FR instructions injected into the generation prompt. */
  writingHints?: string[];
};

export const REPORT_TEMPLATES: Record<ReportKind, ReportTemplate> = {
  seance: {
    kind: "seance",
    label: "Compte rendu de séance",
    shortLabel: "Séance",
    description: "Date, n°, sujets, analyse clinique, hypothèses, suite.",
    sections: [
      "Date",
      "Numéro de séance",
      "Sujets abordés",
      "Analyse clinique",
      "Hypothèses",
      "Pour la prochaine séance",
    ],
  },
  reunion: {
    kind: "reunion",
    label: "Compte rendu de réunion",
    shortLabel: "Réunion",
    description:
      "Présents ; sujets développés ; discussion ~750 mots ; décisions exhaustives ; attentes ; suite.",
    sections: [
      "Présents",
      "Sujets abordés",
      "Discussion",
      "Décisions",
      "En attentes",
      "Sujets à aborder pour la fois d’après",
    ],
    writingHints: [
      "Présents : liste à puces des personnes nommées ou clairement identifiables.",
      "Sujets abordés : listes développées et complètes (puces ou sous-listes), sans omettre un thème traité dans le texte.",
      "Discussion : un résumé développé d’environ 750 mots (viser 700–800), fidèle au déroulé, paragraphes fluides — pas une liste sèche.",
      "Décisions : développées et exhaustives ; chaque décision en puce avec le contexte utile (qui / quoi / échéance si dit).",
      "En attentes : uniquement une liste à puces des points en suspens / à suivre.",
      "Sujets à aborder pour la fois d’après : liste à puces des thèmes proposés pour la prochaine fois.",
    ],
  },
  dipole: {
    kind: "dipole",
    label: "Compte rendu de dipôle",
    shortLabel: "Dipôle",
    description: "Résumé et décisions.",
    sections: ["Résumé", "Les décisions"],
  },
};

export const REPORT_KIND_LIST: ReportKind[] = ["seance", "reunion", "dipole"];

export const DEFAULT_REPORT_KIND: ReportKind = "seance";

export function isReportKind(value: unknown): value is ReportKind {
  return value === "seance" || value === "reunion" || value === "dipole";
}

export function getReportTemplate(kind: ReportKind): ReportTemplate {
  return REPORT_TEMPLATES[kind];
}

/** Empty structured Markdown skeleton (demo / fallback). */
export function emptyReportMarkdown(opts: {
  kind: ReportKind;
  title: string;
  createdAt?: string;
  transcriptHint?: string;
}): string {
  const tpl = getReportTemplate(opts.kind);
  const lines: string[] = [];
  lines.push(`# ${tpl.label}`);
  lines.push("");
  lines.push(`**Titre :** ${opts.title.trim() || "Note"}`);
  if (opts.createdAt) {
    const d = new Date(opts.createdAt);
    if (!Number.isNaN(d.getTime())) {
      lines.push(
        `**Date d’enregistrement :** ${new Intl.DateTimeFormat("fr-FR", {
          dateStyle: "full",
          timeStyle: "short",
        }).format(d)}`,
      );
    }
  }
  lines.push("");
  for (const section of tpl.sections) {
    lines.push(`## ${section}`);
    lines.push("");
    if (section === "Date" && opts.createdAt) {
      const d = new Date(opts.createdAt);
      if (!Number.isNaN(d.getTime())) {
        lines.push(
          new Intl.DateTimeFormat("fr-FR", { dateStyle: "long" }).format(d),
        );
        lines.push("");
        continue;
      }
    }
    if (opts.kind === "reunion" && section === "Discussion") {
      lines.push("_Résumé développé (~750 mots) à compléter_");
    } else if (
      opts.kind === "reunion" &&
      (section === "Présents" ||
        section === "Sujets abordés" ||
        section === "Décisions" ||
        section === "En attentes" ||
        section === "Sujets à aborder pour la fois d’après")
    ) {
      lines.push("- _À compléter_");
    } else {
      lines.push("_À compléter_");
    }
    lines.push("");
  }
  if (opts.transcriptHint?.trim()) {
    lines.push("## Annexe — transcription");
    lines.push("");
    lines.push(opts.transcriptHint.trim());
    lines.push("");
  }
  return lines.join("\n");
}

/** Ensure required ## sections exist (append missing ones). */
export function ensureReportSections(
  markdown: string,
  kind: ReportKind,
): string {
  const tpl = getReportTemplate(kind);
  let body = markdown.trim();
  if (!body) {
    return emptyReportMarkdown({ kind, title: tpl.label });
  }
  if (!/^#\s/m.test(body)) {
    body = `# ${tpl.label}\n\n${body}`;
  }
  for (const section of tpl.sections) {
    const re = new RegExp(
      `^##\\s+${section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`,
      "mi",
    );
    if (!re.test(body)) {
      body = `${body.trimEnd()}\n\n## ${section}\n\n_À compléter_\n`;
    }
  }
  return body.endsWith("\n") ? body : `${body}\n`;
}
