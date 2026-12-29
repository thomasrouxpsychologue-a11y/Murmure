/** A saved diarization as a Markdown or plain text file. */

import { safeMdFileBase } from "./diarize-md";
import { diarizationToMarkdown } from "./export-diarization";
import type { HistoryEntry } from "./history-types";

export type HistoryTextFormat = "md" | "txt";

export type HistoryTextFile = {
  format: HistoryTextFormat;
  filename: string;
  mime: string;
  content: string;
};

const WORD = "A-Za-z0-9À-ÖØ-öø-ÿ";
const UNDERSCORE_BOLD = new RegExp(`(^|[^${WORD}_])__(?=\\S)([^_]*?\\S)__(?![${WORD}_])`, "g");
const UNDERSCORE_ITALIC = new RegExp(`(^|[^${WORD}_])_(?=\\S)([^_]*?\\S)_(?![${WORD}_])`, "g");

function stripInline(line: string): string {
  const escaped: string[] = [];
  const out = line
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, (_, c: string) => `\uE000${escaped.push(c) - 1}\uE001`)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (_, label: string, url: string) => (label === url ? url : `${label} (${url})`))
    .replace(/`+([^`]+)`+/g, "$1")
    .replace(/\*\*\*(\S(?:.*?\S)?)\*\*\*/g, "$1")
    .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, "$1")
    .replace(/~~(\S(?:.*?\S)?)~~/g, "$1")
    .replace(/\*([^\s*](?:[^*]*?[^\s*])?)\*/g, "$1")
    .replace(UNDERSCORE_BOLD, "$1$2")
    .replace(UNDERSCORE_ITALIC, "$1$2")
    .replace(/<br\s*\/?>/gi, "\n");
  return out.replace(/\uE000(\d+)\uE001/g, (_, i: string) => escaped[Number(i)] ?? "");
}

/** Markdown narration without its markup. */
export function markdownToPlainText(markdown: string): string {
  const lines: string[] = [];
  let fenced = false;
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      lines.push(raw);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(raw) || /^\s*=+\s*$/.test(raw)) {
      lines.push("");
      continue;
    }
    let line = raw.replace(/^\s*(>\s?)+/, "");
    const heading = line.match(/^\s*#{1,6}(?:\s+(.*?))?(?:\s+#+)?\s*$/);
    if (heading) line = heading[1] ?? "";
    else line = line.replace(/^(\s*)[-*+]\s+/, "$1• ");
    lines.push(stripInline(line).trimEnd());
  }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

/** The saved narration, edits included; rebuilt from the segments when it was emptied. */
export function historyTextFile(entry: Pick<HistoryEntry, "result" | "markdown">, format: HistoryTextFormat): HistoryTextFile {
  const saved = entry.markdown.trim() ? entry.markdown : diarizationToMarkdown(entry.result);
  const markdown = saved.endsWith("\n") ? saved : `${saved}\n`;
  const base = safeMdFileBase(entry.result.title || "diarisation");
  return format === "md"
    ? { format, filename: `${base}.md`, mime: "text/markdown;charset=utf-8", content: markdown }
    : { format, filename: `${base}.txt`, mime: "text/plain;charset=utf-8", content: markdownToPlainText(markdown) };
}
