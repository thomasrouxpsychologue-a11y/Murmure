/** Cut points, time parsing and the wire format shared by /decoupe and /api/decoupe. */

/** Shortest piece between two cut points. */
export const MIN_PIECE_MS = 500;
/** Most pieces one file may be split into. Each piece is its own server request. */
export const MAX_PIECES = 2000;
/** Rows of a long list shown at a time. */
export const LIST_PAGE = 200;
/** Audio bytes carried by one download response: the size of an upload slice. */
export const CUT_READ_BYTES = 192 * 1024;
/** Smallest download response after the gateway refused larger ones. */
export const CUT_MIN_READ_BYTES = 48 * 1024;
/**
 * Largest exported piece, well inside the 4 GiB that WAV and ZIP headers can
 * describe. Large pieces pass through the database a stretch at a time.
 */
export const CUT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024 * 1024;
/** Most of one exported piece held in the database at once. */
export const CUT_HELD_BYTES = 160 * 1024 * 1024;
/**
 * Exported audio a phone or tablet holds in memory at once. iOS closes a tab
 * that uses too much, and a download may briefly hold the export twice.
 */
export const CUT_MOBILE_EXPORT_BYTES = 256 * 1024 * 1024;
/** Exported audio a computer holds at once; desktop browsers keep large blobs on disk. */
export const CUT_DESKTOP_EXPORT_BYTES = 2 * 1024 * 1024 * 1024;
/** Seconds of audio in one server-made listening clip (about 180 KiB). */
export const PREVIEW_SECONDS = 36;

export type CutFormat = "original" | "mp3" | "wav";
export type CutTarget = CutFormat | "import";

export type CutSourceInfo = {
  durationMs: number;
  /** Container and codec found by ffmpeg, e.g. "MP3". */
  sourceLabel: string;
  /** What "original" produces. */
  originalExt: string;
  originalLabel: string;
  /** False when the original format cannot be kept and MP3 replaces it. */
  keepsOriginal: boolean;
  /** MIME type a browser would play the source with. */
  playMime: string;
  peaksPerSec: number;
  peakCount: number;
};

export type Piece = { index: number; startMs: number; endMs: number };

export function piecesOf(cuts: number[], durationMs: number): Piece[] {
  const edges = [0, ...cuts, durationMs];
  return edges.slice(0, -1).map((startMs, index) => ({ index, startMs, endMs: edges[index + 1]! }));
}

/** Why a cut cannot go at `ms`, or null when it can. `ignore` is the index of a cut being moved. */
export function cutRefusal(cuts: number[], ms: number, durationMs: number, ignore = -1): string | null {
  if (!Number.isFinite(ms)) return "Temps illisible.";
  if (ms <= 0 || ms >= durationMs) return `Choisissez un temps entre 0:00 et ${formatTime(durationMs)}.`;
  if (ignore < 0 && cuts.length >= MAX_PIECES - 1) return `Maximum ${MAX_PIECES} morceaux.`;
  const gap = MIN_PIECE_MS;
  if (ms < gap || durationMs - ms < gap) return "Trop près du début ou de la fin (0,5 s minimum).";
  if (cuts.some((c, i) => i !== ignore && Math.abs(c - ms) < gap)) return "Une coupe existe déjà à cet endroit (0,5 s minimum entre deux coupes).";
  return null;
}

export function addCut(cuts: number[], ms: number): number[] {
  return [...cuts, Math.round(ms)].sort((a, b) => a - b);
}

/** Keep a dragged cut between its neighbours. */
export function clampCut(cuts: number[], index: number, ms: number, durationMs: number): number {
  const lo = (index > 0 ? cuts[index - 1]! : 0) + MIN_PIECE_MS;
  const hi = (index < cuts.length - 1 ? cuts[index + 1]! : durationMs) - MIN_PIECE_MS;
  return Math.round(Math.max(lo, Math.min(hi, ms)));
}

export type SplitResult = { cuts: number[] } | { error: string };

export function splitEqual(durationMs: number, parts: number): SplitResult {
  if (!Number.isInteger(parts) || parts < 2) return { error: "Indiquez au moins 2 parties." };
  if (parts > MAX_PIECES) return { error: `Maximum ${MAX_PIECES} parties.` };
  if (durationMs / parts < MIN_PIECE_MS) return { error: "Trop de parties : chaque morceau doit durer au moins 0,5 s." };
  return { cuts: Array.from({ length: parts - 1 }, (_, i) => Math.round((durationMs * (i + 1)) / parts)) };
}

export function splitEvery(durationMs: number, stepMs: number): SplitResult {
  if (!Number.isFinite(stepMs) || stepMs < MIN_PIECE_MS) return { error: "Indiquez un intervalle d’au moins 0,5 s." };
  if (stepMs >= durationMs) return { error: `L’intervalle doit être plus court que l’audio (${formatTime(durationMs)}).` };
  if (Math.ceil(durationMs / stepMs) > MAX_PIECES + 1) return { error: `Plus de ${MAX_PIECES} morceaux : choisissez un intervalle plus long.` };
  const cuts: number[] = [];
  for (let i = 1; ; i++) {
    const at = Math.round(i * stepMs);
    // A sliver at the end stays with the last piece.
    if (durationMs - at < MIN_PIECE_MS) break;
    cuts.push(at);
  }
  if (!cuts.length) return { error: "L’intervalle doit être plus court que l’audio." };
  if (cuts.length >= MAX_PIECES) return { error: `Plus de ${MAX_PIECES} morceaux : choisissez un intervalle plus long.` };
  return { cuts };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** m:ss.d or h:mm:ss.d */
export function formatTime(ms: number, tenths = true): string {
  const total = Math.max(0, Math.round(ms / 100));
  const t = total % 10;
  const s = Math.floor(total / 10);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const clock = h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
  return tenths ? `${clock},${t}` : clock;
}

/** Parse "90", "1:30", "1:02:03,5", "1m30s", "2 min" into milliseconds. */
export function parseTime(raw: string): number | null {
  const s = raw.trim().toLowerCase().replace(/,/g, ".");
  if (!s) return null;
  let sec: number;
  if (/^\d+(\.\d+)?$|^\.\d+$/.test(s)) {
    sec = Number(s);
  } else if (/^\d+(:\d{1,2}){1,2}(\.\d+)?$/.test(s)) {
    const parts = s.split(":").map(Number);
    if (parts.slice(1).some((p) => p >= 60)) return null;
    sec = parts.reduce((n, p) => n * 60 + p, 0);
  } else {
    const m = s.replace(/\s+/g, "").match(/^(?:(\d+)h)?(?:(\d+)(?:min|mn|m))?(?:(\d+(?:\.\d+)?)(s|sec)?)?$/);
    if (!m || (!m[1] && !m[2] && !m[4])) return null;
    sec = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  }
  return Number.isFinite(sec) ? Math.round(sec * 1000) : null;
}

const TICKS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 14400, 21600, 28800];

/** Spacing of time-axis labels, in milliseconds. */
export function tickStep(spanMs: number, widthPx: number, minPx = 80): number {
  const want = (spanMs / 1000) * (minPx / Math.max(1, widthPx));
  return Math.round((TICKS.find((t) => t >= want) ?? 28800) * 1000);
}

export function fileBase(name: string): string {
  return name.trim().replace(/\.[a-z0-9]{1,5}$/i, "").trim() || "audio";
}

export function pieceName(source: string, index: number, total: number, ext: string): string {
  const base =
    fileBase(source)
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\w-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 60) || "audio";
  return `${base}_${String(index + 1).padStart(Math.max(2, String(total).length), "0")}.${ext}`;
}

/* One response: "CUT1", a 4-byte header length, a JSON header, then audio bytes. */
const MAGIC = [0x43, 0x55, 0x54, 0x31];

export function encodeFrame(head: unknown, body: Uint8Array): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(head));
  const out = new Uint8Array(8 + json.length + body.length);
  out.set(MAGIC, 0);
  new DataView(out.buffer).setUint32(4, json.length);
  out.set(json, 8);
  out.set(body, 8 + json.length);
  return out;
}

export function decodeFrame<T>(buf: ArrayBuffer): { head: T; body: Uint8Array } | null {
  const u8 = new Uint8Array(buf);
  if (u8.length < 8 || MAGIC.some((b, i) => u8[i] !== b)) return null;
  const len = new DataView(buf).getUint32(4);
  if (8 + len > u8.length) return null;
  try {
    return { head: JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + len))) as T, body: u8.subarray(8 + len) };
  } catch {
    return null;
  }
}

export type CutProgress = {
  done: boolean;
  step: number;
  /** Share of the piece already cut, 0..1. */
  share: number;
  ext: string;
  mime: string;
  /** Bytes stored on the server. */
  size: number;
  /** Base64 container header to put before the stored bytes. */
  header?: string;
  note?: string;
  /** No progress in this reply: ask again for the same step. */
  wait?: boolean;
  /** The server is indexing a long file and made progress. */
  indexing?: boolean;
  /** Bytes ready to fetch while the piece is still being cut; fetched bytes are then freed. */
  ready?: number;
};
