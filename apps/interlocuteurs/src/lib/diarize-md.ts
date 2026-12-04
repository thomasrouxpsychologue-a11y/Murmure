/**
 * Build / normalize speaker-diarized Markdown for export.
 */

export type DiarizeTurn = {
  speaker: string;
  text: string;
};

/** Safe download basename (FR titles OK → ASCII-ish). */
export function safeMdFileBase(title: string): string {
  const base = (title.trim() || "note")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\w.-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 60);
  return base || "note";
}

/** Wrap a plain transcript as minimal Markdown (single speaker fallback). */
export function plainTranscriptToMarkdown(opts: {
  title: string;
  createdAt?: string;
  transcript: string;
}): string {
  const lines: string[] = [];
  lines.push(`# ${opts.title.trim() || "Note"}`);
  if (opts.createdAt) {
    const d = new Date(opts.createdAt);
    if (!Number.isNaN(d.getTime())) {
      lines.push("");
      lines.push(
        `_${new Intl.DateTimeFormat("fr-FR", {
          dateStyle: "full",
          timeStyle: "short",
        }).format(d)}_`,
      );
    }
  }
  lines.push("");
  lines.push("## Transcription");
  lines.push("");
  lines.push(opts.transcript.trim());
  lines.push("");
  return lines.join("\n");
}

/** Format speaker turns as Markdown. */
export function turnsToMarkdown(opts: {
  title: string;
  createdAt?: string;
  turns: DiarizeTurn[];
}): string {
  const lines: string[] = [];
  lines.push(`# ${opts.title.trim() || "Note"}`);
  if (opts.createdAt) {
    const d = new Date(opts.createdAt);
    if (!Number.isNaN(d.getTime())) {
      lines.push("");
      lines.push(
        `_${new Intl.DateTimeFormat("fr-FR", {
          dateStyle: "full",
          timeStyle: "short",
        }).format(d)}_`,
      );
    }
  }
  lines.push("");
  lines.push("## Diarisation");
  lines.push("");
  for (const turn of opts.turns) {
    const speaker = (turn.speaker || "Locuteur").trim();
    const text = turn.text.trim();
    if (!text) continue;
    lines.push(`### ${speaker}`);
    lines.push("");
    lines.push(text);
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}

/**
 * If the model already returned Markdown with headings / bold speakers, keep it
 * and ensure a title heading exists.
 */
export function normalizeDiarizationMarkdown(
  raw: string,
  title: string,
  createdAt?: string,
): string {
  const body = raw.trim();
  if (!body) {
    return plainTranscriptToMarkdown({ title, createdAt, transcript: "" });
  }
  if (/^#\s/m.test(body)) {
    return body.endsWith("\n") ? body : `${body}\n`;
  }
  const header = plainTranscriptToMarkdown({
    title,
    createdAt,
    transcript: "",
  }).replace(/\n## Transcription\n\n$/, "\n");
  return `${header}## Diarisation\n\n${body}\n`;
}

/** Trigger a browser download of a .md file. */
export function downloadMarkdownFile(filenameBase: string, markdown: string): void {
  const name = `${safeMdFileBase(filenameBase)}.md`;
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}
