/**
 * Open Murmure journal and hand off a diarized session (postMessage + fallbacks).
 * Phone / Safari: prefer clipboard — window.open is unreliable in iOS Safari / PWA.
 */

import { isAppleWebKit } from "./audio-file";
import { resultToTurns } from "./diarization-build";
import type { DiarizationResult } from "./diarization-types";

export const MURMURE_LIVE_URL = "https://murmure-5075.apps.grok.bot";
export const HANDOFF_TYPE = "murmure-interlocuteurs-handoff-v1" as const;
export const HANDOFF_READY_TYPE = "murmure-handoff-ready" as const;

export type MurmureHandoffPayload = {
  type: typeof HANDOFF_TYPE;
  title: string;
  createdAt: string;
  transcript: string;
  diarizationMd: string;
  diarization: DiarizationResult;
  source: "interlocuteurs";
  surface?: "mobile" | "desktop";
};

export function murmureAppUrl(): string {
  if (typeof window === "undefined") return MURMURE_LIVE_URL;
  const h = window.location.hostname;
  if (h === "localhost" || h === "127.0.0.1") {
    return "http://127.0.0.1:3000";
  }
  return MURMURE_LIVE_URL;
}

export function isMurmureOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return (
      u.origin === new URL(MURMURE_LIVE_URL).origin ||
      /^murmure([a-z0-9-]*)\.apps\.grok\.bot$/i.test(u.hostname) ||
      u.hostname === "localhost" ||
      u.hostname === "127.0.0.1"
    );
  } catch {
    return false;
  }
}

export function buildMurmureHandoff(opts: {
  title: string;
  result: DiarizationResult;
  markdown: string;
  surface?: "mobile" | "desktop";
}): MurmureHandoffPayload {
  const turns = resultToTurns(opts.result);
  const transcript =
    turns.map((t) => `${t.speaker}: ${t.text}`).join("\n\n").trim() ||
    opts.result.segments.map((s) => s.text).join(" ").trim();

  return {
    type: HANDOFF_TYPE,
    title: opts.title.trim() || opts.result.title || "Diarisation",
    createdAt: opts.result.createdAt || new Date().toISOString(),
    transcript,
    diarizationMd: opts.markdown.trim(),
    diarization: opts.result,
    source: "interlocuteurs",
    surface: opts.surface,
  };
}

/** Plain narration text for clipboard (Locuteur : …). */
export function narrationPlainText(opts: {
  title: string;
  result: DiarizationResult;
  markdown?: string;
}): string {
  const md = (opts.markdown || "").trim();
  if (md) return md;
  const turns = resultToTurns(opts.result);
  const body = turns
    .map((t) => `${t.speaker} : ${t.text}`)
    .join("\n\n")
    .trim();
  const title = opts.title.trim() || opts.result.title || "Diarisation";
  return body ? `# ${title}\n\n${body}` : title;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const value = text.trim();
  if (!value) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // fall through
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function downloadHandoff(payload: MurmureHandoffPayload): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const base = (payload.title || "diarisation")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\w.-]+/g, "_")
    .slice(0, 48);
  a.download = `${base || "diarisation"}-murmure.json`;
  a.click();
  URL.revokeObjectURL(url);
}

function preferClipboardHandoff(surface?: "mobile" | "desktop"): boolean {
  if (surface === "mobile") return true;
  return isAppleWebKit();
}

/**
 * Send diarization into Murmure journal.
 * Phone/Safari: clipboard first (window.open is often a dead end on iOS).
 * Desktop: popup + postMessage, then clipboard, then JSON download.
 */
export async function sendToMurmureJournal(
  payload: MurmureHandoffPayload,
): Promise<"posted" | "clipboard" | "download"> {
  const target = `${murmureAppUrl()}/?from=interlocuteurs`;
  const murmureOrigin = new URL(murmureAppUrl()).origin;
  const phoneSafe = preferClipboardHandoff(payload.surface);

  if (!phoneSafe) {
    // Keep window.opener so Murmure can signal HANDOFF_READY back.
    const popup = window.open(target, "murmure-journal");
    if (popup) {
      let sent = false;
      const send = () => {
        if (sent) return;
        sent = true;
        try {
          popup.postMessage(payload, murmureOrigin);
        } catch {
          // ignore
        }
      };
      const onMsg = (ev: MessageEvent) => {
        if (!isMurmureOrigin(ev.origin)) return;
        if (
          ev.data &&
          typeof ev.data === "object" &&
          (ev.data as { type?: string }).type === HANDOFF_READY_TYPE
        ) {
          send();
        }
      };
      window.addEventListener("message", onMsg);
      window.setTimeout(send, 800);
      window.setTimeout(send, 2000);
      window.setTimeout(() => window.removeEventListener("message", onMsg), 8000);
      return "posted";
    }
  }

  const copied = await copyTextToClipboard(JSON.stringify(payload));
  if (copied) {
    // Soft navigate so the user keeps a chance to paste if Murmure asks.
    window.setTimeout(() => {
      window.location.assign(`${target}&via=clipboard`);
    }, 120);
    return "clipboard";
  }

  downloadHandoff(payload);
  window.setTimeout(() => {
    window.location.assign(`${target}&via=file`);
  }, 120);
  return "download";
}
