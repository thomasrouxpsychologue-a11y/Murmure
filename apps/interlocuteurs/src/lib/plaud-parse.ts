/**
 * Read Plaud MCP tool payloads. Hosted catalogs mix V2 and legacy shapes.
 */

export type PlaudRecording = {
  id: string;
  name: string;
  createdAt: string | null;
  durationSec: number | null;
};

export type PlaudDownload = {
  url: string;
  name: string | null;
  mime: string | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

/** Tool results arrive as JSON text, or already parsed. */
export function parseToolPayload(result: unknown): unknown {
  const rec = asRecord(result);
  if (!rec) return result;
  if (rec.structuredContent != null) return rec.structuredContent;
  const content = rec.content;
  if (!Array.isArray(content)) return result;
  const texts = content
    .map((item) => (asRecord(item)?.type === "text" ? text(asRecord(item)?.text) : null))
    .filter((item): item is string => Boolean(item));
  if (!texts.length) return result;
  const joined = texts.join("\n");
  try {
    return JSON.parse(joined) as unknown;
  } catch {
    return joined;
  }
}

function recordingOf(value: unknown): PlaudRecording | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const id = text(rec.id) || text(rec.file_id) || text(rec.fileId);
  if (!id) return null;
  const name = text(rec.name) || text(rec.filename) || text(rec.title) || id;
  const created = text(rec.created_at) || text(rec.createdAt) || text(rec.start_at) || text(rec.startAt);
  const durationMs = num(rec.duration_ms) ?? num(rec.durationMs);
  const duration = num(rec.duration) ?? num(rec.durationSec) ?? num(rec.duration_sec);
  const durationSec = durationMs != null ? durationMs / 1000 : duration != null && duration > 10_000 ? duration / 1000 : duration;
  return { id, name, createdAt: created, durationSec: durationSec != null && durationSec > 0 ? durationSec : null };
}

function listFrom(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const rec = asRecord(payload);
  if (!rec) return [];
  for (const key of ["recordings", "files", "items", "data", "list"]) {
    if (Array.isArray(rec[key])) return rec[key] as unknown[];
  }
  const nested = asRecord(rec.result) || asRecord(rec.data);
  return nested ? listFrom(nested) : [];
}

export function parseRecordingList(payload: unknown): { recordings: PlaudRecording[]; next: string | null } {
  const rec = asRecord(payload);
  const recordings = listFrom(payload).map(recordingOf).filter((item): item is PlaudRecording => Boolean(item));
  const next =
    text(rec?.next_cursor) ||
    text(rec?.nextCursor) ||
    text(rec?.cursor) ||
    (typeof rec?.next_scan_page === "number" ? String(rec.next_scan_page) : text(rec?.next_scan_page));
  const complete = rec?.complete === true || rec?.has_more === false;
  return { recordings, next: complete ? null : next };
}

function httpsUrl(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function walkDownloads(value: unknown, found: PlaudDownload[]): void {
  if (!value) return;
  if (Array.isArray(value)) {
    for (const item of value) walkDownloads(item, found);
    return;
  }
  const rec = asRecord(value);
  if (!rec) return;
  const url =
    httpsUrl(rec.download_url) ||
    httpsUrl(rec.downloadUrl) ||
    httpsUrl(rec.audio_url) ||
    httpsUrl(rec.audioUrl) ||
    httpsUrl(rec.url);
  const kind = `${text(rec.type) || ""} ${text(rec.content_type) || ""} ${text(rec.mime) || ""} ${text(rec.kind) || ""}`.toLowerCase();
  const audioish = !kind.trim() || /audio|mp3|wav|m4a|aac|mpeg|recording|file-audio|original/.test(kind);
  if (url && audioish && rec.download_available !== false) {
    found.push({
      url,
      name: text(rec.filename) || text(rec.name),
      mime: text(rec.mime) || text(rec.content_type) || text(rec.contentType),
    });
  }
  for (const child of Object.values(rec)) {
    if (child && typeof child === "object") walkDownloads(child, found);
  }
}

export function parseDownload(payload: unknown): PlaudDownload | null {
  const found: PlaudDownload[] = [];
  walkDownloads(payload, found);
  return found[0] ?? null;
}

export function parseAccountLabel(payload: unknown): string | null {
  const rec = asRecord(payload);
  if (!rec) return null;
  return text(rec.email) || text(rec.name) || text(rec.nickname) || text(asRecord(rec.user)?.email) || text(asRecord(rec.user)?.name);
}

/** Hosts a Plaud download may use. Anything else is refused. */
export function allowedDownloadHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host === "plaud.ai" ||
      host.endsWith(".plaud.ai") ||
      host.endsWith(".amazonaws.com") ||
      host.endsWith(".cloudfront.net") ||
      host.endsWith(".aliyuncs.com")
    );
  } catch {
    return false;
  }
}
