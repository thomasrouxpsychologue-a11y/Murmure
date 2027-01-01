/**
 * Markdown report and analysis models for Murmure (FR).
 */

export type ReportKind =
  | "resume"
  | "clinique"
  | "prochain"
  | "facture"
  | "seance"
  | "reunion"
  | "dipole";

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
  resume: {
    kind: "resume",
    label: "Résumé",
    shortLabel: "Résumé",
    description: "Synthèse fidèle du texte de cette partie seulement.",
    sections: ["Résumé"],
    writingHints: [
      "Résumé : une synthèse complète du texte fourni, du début à la fin, sans rien ajouter d’une autre partie.",
    ],
  },
  clinique: {
    kind: "clinique",
    label: "Analyse clinique",
    shortLabel: "Analyse clinique",
    description: "Enjeux, hypothèses prudentes, uniquement d’après cette partie.",
    sections: ["Analyse clinique", "Hypothèses"],
    writingHints: [
      "Analyse clinique : synthèse des enjeux présents dans ce texte seulement.",
      "Hypothèses : puces prudentes, appuyées uniquement sur ce texte.",
    ],
  },
  prochain: {
    kind: "prochain",
    label: "Travail pour le prochain patient",
    shortLabel: "Travail pour le prochain patient",
    description: "Ce qu’il faut retenir et préparer pour la suite, d’après cette partie.",
    sections: ["Travail pour le prochain patient"],
    writingHints: [
      "Travail pour le prochain patient : points à retenir, questions ouvertes et préparation, uniquement d’après ce texte.",
    ],
  },
  facture: {
    kind: "facture",
    label: "Facture",
    shortLabel: "Facture",
    description: "Date, personnes, prestation, durée et montant s’ils sont dits.",
    sections: ["Date", "Personnes", "Prestation", "Durée", "Montant", "Mentions"],
    writingHints: [
      "N’invente aucun montant, aucune durée et aucune date absents du texte.",
      "Si une information manque, écris « Non précisé dans le texte ».",
    ],
  },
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
      "Présents ; sujets développés ; discussion intégrale ; décisions exhaustives ; attentes ; suite.",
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
      "Discussion : un compte rendu fidèle au déroulé, du début à la fin, en paragraphes fluides — pas une liste sèche. N’omets aucun passage de la diarisation.",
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

export const REPORT_KIND_LIST: ReportKind[] = [
  "resume",
  "clinique",
  "prochain",
  "facture",
  "seance",
  "reunion",
  "dipole",
];

export const DEFAULT_REPORT_KIND: ReportKind = "seance";

export function isReportKind(value: unknown): value is ReportKind {
  return (
    value === "resume" ||
    value === "clinique" ||
    value === "prochain" ||
    value === "facture" ||
    value === "seance" ||
    value === "reunion" ||
    value === "dipole"
  );
}

export function getReportTemplate(kind: ReportKind): ReportTemplate {
  return REPORT_TEMPLATES[kind];
}

/** Same zone as the Markdown files of Interlocuteurs; the server runs in UTC. */
const SESSION_DATE_FORMAT = new Intl.DateTimeFormat("fr-FR", { dateStyle: "full", timeStyle: "short", timeZone: "Europe/Paris" });
const FILE_DATE = /^(?:#?[^\n]*\n+)?(?:\*\*)?Date(?:\*\*)?\s*:\s*([^\n]+)\n+(?:\*\*)?Durée(?:\*\*)?\s*:[^\n]*\n+(?:\*\*)?Locuteurs(?:\*\*)?\s*:/;

/** One short line, or "" when there is no usable date. */
export function cleanSessionDate(value: unknown): string {
  if (typeof value !== "string") return "";
  const line = value.replace(/[#*_`<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
  return /\d/.test(line) ? line : "";
}

/**
 * When the session took place: the date written in a file of Interlocuteurs,
 * else the time its handoff gave. Never the time a text was pasted.
 */
export function sessionDate(opts: { markdown?: string; transcript?: string; recordedAt?: string }): string {
  for (const text of [opts.markdown, opts.transcript]) {
    const written = text?.slice(0, 1000).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimStart().match(FILE_DATE);
    const date = cleanSessionDate(written?.[1]);
    if (date) return date;
  }
  const at = opts.recordedAt ? new Date(opts.recordedAt) : null;
  return at && !Number.isNaN(at.getTime()) ? SESSION_DATE_FORMAT.format(at) : "";
}

const capitalized = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const NO_DATE = /^(?:$|n\/?a$|.*(?:(?:non|pas) (?:été )?(?:précis|renseign|spécifi|mentionn|indiqu|communiqu|fourni|disponib|défini)|à compléter|inconnue|indéterminée|aucune|pas de date|manquant|absent))/i;

/** Put the session date in a report that lacks it. */
export function withSessionDate(markdown: string, kind: ReportKind, date: string): string {
  if (!date) return markdown;
  const shown = capitalized(date);
  if (getReportTemplate(kind).sections.includes("Date")) {
    return markdown.replace(/(^##[ \t]+Date[ \t]*\n)([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/im, (all, head: string, body: string) => {
      const text = body.replace(/[\s*_\-–—.:]+/g, " ").trim();
      return NO_DATE.test(text) && !/\d/.test(text) ? `${head}\n${shown}\n\n` : all;
    });
  }
  const top = markdown.split(/^##[ \t]/m)[0]!;
  if (/^\W*Date\b/im.test(top)) return markdown;
  return markdown.replace(/^(#[ \t][^\n]*)\n*/, `$1\n\n**Date :** ${shown}\n\n`);
}

/** Empty structured Markdown skeleton (demo / fallback). */
export function emptyReportMarkdown(opts: {
  kind: ReportKind;
  title: string;
  createdAt?: string;
  sessionDate?: string;
  transcriptHint?: string;
}): string {
  const tpl = getReportTemplate(opts.kind);
  const lines: string[] = [];
  lines.push(`# ${tpl.label}`);
  lines.push("");
  lines.push(`**Titre :** ${opts.title.trim() || "Note"}`);
  if (opts.sessionDate) {
    lines.push(`**Date d’enregistrement :** ${capitalized(opts.sessionDate)}`);
  } else if (opts.createdAt) {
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
    if (section === "Date" && opts.sessionDate) {
      lines.push(capitalized(opts.sessionDate));
      lines.push("");
      continue;
    }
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
      lines.push("_Discussion intégrale à compléter_");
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
