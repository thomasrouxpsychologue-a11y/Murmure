import { resultToTurns } from "./diarization-build";
import { safeMdFileBase, turnsToMarkdown } from "./diarize-md";
import type { DiarizationResult } from "./diarization-types";

function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** HH:MM:SS,mmm for SRT. */
export function formatSrtTime(sec: number): string {
  const msTotal = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(msTotal / 3_600_000);
  const m = Math.floor((msTotal % 3_600_000) / 60_000);
  const s = Math.floor((msTotal % 60_000) / 1000);
  const ms = msTotal % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

/** Compact clock for UI (m:ss or h:mm:ss). */
export function formatClockSec(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function diarizationToSrt(result: DiarizationResult): string {
  const labelOf = new Map(result.speakers.map((s) => [s.id, s.label]));
  const blocks: string[] = [];
  let idx = 1;
  for (const seg of result.segments) {
    const speaker = labelOf.get(seg.speakerId) || "Locuteur";
    const text = seg.text.trim();
    if (!text) continue;
    blocks.push(
      [
        String(idx++),
        `${formatSrtTime(seg.start)} --> ${formatSrtTime(seg.end)}`,
        `[${speaker}] ${text}`,
        "",
      ].join("\n"),
    );
  }
  return blocks.join("\n").trimEnd() + "\n";
}

export function diarizationToJson(result: DiarizationResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}

export function diarizationToMarkdown(result: DiarizationResult): string {
  const turns = resultToTurns(result).map((t) => ({
    speaker: t.speaker,
    text: t.text,
  }));
  return turnsToMarkdown({
    title: result.title,
    createdAt: result.createdAt,
    turns,
  });
}

export function downloadDiarizationJson(result: DiarizationResult): void {
  const name = `${safeMdFileBase(result.title || "diarisation")}.json`;
  downloadBlob(
    name,
    new Blob([diarizationToJson(result)], {
      type: "application/json;charset=utf-8",
    }),
  );
}

export function downloadDiarizationSrt(result: DiarizationResult): void {
  const name = `${safeMdFileBase(result.title || "diarisation")}.srt`;
  downloadBlob(
    name,
    new Blob([diarizationToSrt(result)], {
      type: "application/x-subrip;charset=utf-8",
    }),
  );
}

export function downloadDiarizationMarkdown(result: DiarizationResult): void {
  const name = `${safeMdFileBase(result.title || "diarisation")}.md`;
  downloadBlob(
    name,
    new Blob([diarizationToMarkdown(result)], {
      type: "text/markdown;charset=utf-8",
    }),
  );
}
