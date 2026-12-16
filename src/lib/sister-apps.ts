/** Live sister apps on Cursor hosting (same product family). */

export const MURMURE_LIVE_URL = "https://murmure.apps.grok.bot";
export const INTERLOCUTEURS_LIVE_URL = "https://interlocuteurs.apps.grok.bot";

export const HANDOFF_TYPE = "murmure-interlocuteurs-handoff-v1" as const;
export const HANDOFF_READY_TYPE = "murmure-handoff-ready" as const;

export type InterlocuteursHandoffV1 = {
  type: typeof HANDOFF_TYPE;
  title: string;
  createdAt: string;
  /** Plain transcript for Murmure journal search / brut. */
  transcript: string;
  diarizationMd: string;
  diarization: unknown;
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

export function interlocuteursAppUrl(path: "" | "/mobile" | "/desktop" = ""): string {
  if (typeof window === "undefined") {
    return `${INTERLOCUTEURS_LIVE_URL}${path}`;
  }
  const h = window.location.hostname;
  if (h === "localhost" || h === "127.0.0.1") {
    return `http://127.0.0.1:3010${path}`;
  }
  return `${INTERLOCUTEURS_LIVE_URL}${path}`;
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

export function isInterlocuteursOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return (
      u.origin === new URL(INTERLOCUTEURS_LIVE_URL).origin ||
      u.hostname === "localhost" ||
      u.hostname === "127.0.0.1"
    );
  } catch {
    return false;
  }
}

export function parseInterlocuteursHandoff(
  raw: unknown,
): InterlocuteursHandoffV1 | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.type !== HANDOFF_TYPE) return null;
  if (typeof o.title !== "string") return null;
  if (typeof o.createdAt !== "string") return null;
  if (typeof o.transcript !== "string") return null;
  if (typeof o.diarizationMd !== "string") return null;
  if (o.source !== "interlocuteurs") return null;
  return {
    type: HANDOFF_TYPE,
    title: o.title.trim() || "Diarisation Interlocuteurs",
    createdAt: o.createdAt,
    transcript: o.transcript,
    diarizationMd: o.diarizationMd,
    diarization: o.diarization,
    source: "interlocuteurs",
    surface: o.surface === "mobile" || o.surface === "desktop" ? o.surface : undefined,
  };
}
