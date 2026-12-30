/**
 * Parse diarization / transcript text imported into Murmure (no audio).
 */

import { parseInterlocuteursHandoff, type InterlocuteursHandoffV1 } from "./sister-apps";

export type IngestedText = {
  title: string;
  transcript: string;
  diarizationMd?: string;
  diarization?: unknown;
  sourceLabel: string;
  fromInterlocuteurs?: boolean;
  recordedAt?: string;
};

const TEXT_EXT = /\.(md|markdown|txt|text|json)$/i;

export function isAcceptableTextPick(file: File): boolean {
  const name = file.name || "";
  if (TEXT_EXT.test(name)) return true;
  const type = (file.type || "").toLowerCase();
  return (
    type.startsWith("text/") ||
    type === "application/json" ||
    type === "application/markdown" ||
    type === ""
  );
}

export function titleFromFileName(fileName?: string): string {
  const raw = (fileName || "").trim();
  if (!raw) return "";
  const base = raw.replace(/^.*[/\\]/, "").replace(/\.[^.]+$/, "");
  return base.replace(/[_-]+/g, " ").trim();
}

/** Strip markdown headings / emphasis into plain-ish transcript for search + CR. */
export function markdownToPlainTranscript(md: string): string {
  return md
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function titleFromMarkdown(md: string): string | null {
  const m = md.match(/^#\s+(.+)\s*$/m);
  return m?.[1]?.trim() || null;
}

function looksLikeDiarizationMarkdown(md: string): boolean {
  return (
    /^##\s+Diarisation\b/im.test(md) ||
    /^###\s+(Locuteur|Speaker|Interlocuteur)\b/im.test(md) ||
    /^###\s+\S+/m.test(md)
  );
}

export function ingestPlainOrMarkdown(
  raw: string,
  opts?: { fileName?: string; preferAsDiarization?: boolean },
): IngestedText {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) {
    throw new Error("Texte vide — collez ou importez une diarisation.");
  }

  const fromName = titleFromFileName(opts?.fileName);
  const mdTitle = titleFromMarkdown(text);
  const asDiarization =
    opts?.preferAsDiarization ||
    looksLikeDiarizationMarkdown(text) ||
    /\.md$/i.test(opts?.fileName || "");

  if (asDiarization) {
    const title = mdTitle || fromName || "Diarisation";
    return {
      title,
      transcript: markdownToPlainTranscript(text),
      diarizationMd: text.endsWith("\n") ? text : `${text}\n`,
      sourceLabel: opts?.fileName?.trim() || "collage Markdown",
    };
  }

  return {
    title: fromName || mdTitle || "Note",
    transcript: text,
    sourceLabel: opts?.fileName?.trim() || "collage texte",
  };
}

export function ingestInterlocuteursPayload(
  handoff: InterlocuteursHandoffV1,
): IngestedText {
  return {
    title: handoff.title.trim() || "Diarisation Interlocuteurs",
    transcript: handoff.transcript.trim(),
    diarizationMd: handoff.diarizationMd.trim() || undefined,
    diarization: handoff.diarization,
    sourceLabel: "Interlocuteurs",
    fromInterlocuteurs: true,
    recordedAt: handoff.createdAt || undefined,
  };
}

/** Pasted text, or the narration JSON that Interlocuteurs copies to the clipboard. */
export function ingestPastedText(raw: string): IngestedText {
  if (/^\s*\{/.test(raw)) {
    let json: unknown = null;
    try {
      json = JSON.parse(raw);
    } catch {
      json = null;
    }
    const handoff = parseInterlocuteursHandoff(json);
    if (handoff) return ingestInterlocuteursPayload(handoff);
  }
  return ingestPlainOrMarkdown(raw, { preferAsDiarization: true });
}

export async function ingestTextFile(file: File): Promise<IngestedText> {
  if (!file.size) {
    throw new Error("Fichier vide.");
  }
  // A handoff JSON holds the text three times; 16 MiB leaves ample room for the longest transcript.
  const MAX = 16 * 1024 * 1024;
  if (file.size > MAX) {
    throw new Error(
      "Fichier texte trop volumineux (max ~16 Mo). Exportez une diarisation plus courte depuis Interlocuteurs.",
    );
  }

  const raw = await file.text();
  const name = file.name || "import.txt";

  if (/\.json$/i.test(name) || /^\s*\{/.test(raw)) {
    let json: unknown;
    try {
      json = JSON.parse(raw) as unknown;
    } catch {
      throw new Error("JSON invalide.");
    }
    const handoff = parseInterlocuteursHandoff(json);
    if (handoff) return ingestInterlocuteursPayload(handoff);
    throw new Error(
      "JSON non reconnu. Attendu : export « Enregistrer dans Murmure » depuis Interlocuteurs.",
    );
  }

  return ingestPlainOrMarkdown(raw, {
    fileName: name,
    preferAsDiarization: /\.md$/i.test(name),
  });
}
