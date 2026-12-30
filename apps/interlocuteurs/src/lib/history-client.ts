/** Browser side of /api/history: sliced transfers and retries. */

import { apiFetch } from "./api-fetch";
import { CHUNK_RETRY_BYTES, MIN_UPLOAD_BYTES } from "./audio-limits";
import {
  HISTORY_MAX_BYTES,
  HISTORY_WRITE_BYTES,
  newHistoryId,
  type HistoryEntry,
  type HistorySummary,
  type MarkdownSummary,
} from "./history-types";
import { GatewayError, readJsonResponse } from "./http-json";
import { backoff, isRetryableStatus, isTransientNetworkError } from "./transient-network";

const TIMEOUT_MS = 30_000;
/** Browsers cap keepalive request bodies at 64 KiB. */
const KEEPALIVE_BYTES = 60 * 1024;

export class HistoryError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
    readonly code?: string,
  ) {
    super(message);
    this.name = "HistoryError";
  }
}

type Body = { error?: string; retryable?: boolean; code?: string };

async function request<T>(url: string, init: RequestInit = {}, maxAttempts = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await apiFetch(url, { ...init, timeoutMs: TIMEOUT_MS });
      const body = await readJsonResponse<T & Body>(res, "Historique indisponible");
      if (!res.ok) {
        throw new HistoryError(
          body.error || `Historique indisponible (${res.status}).`,
          res.status,
          body.retryable ?? isRetryableStatus(res.status),
          body.code,
        );
      }
      return body;
    } catch (err) {
      const retry = err instanceof HistoryError ? err.retryable : isTransientNetworkError(err);
      const limited = err instanceof HistoryError && err.status === 429;
      // Rate limits reset per minute, so wait those out longer.
      if (!retry || attempt >= (limited ? Math.max(maxAttempts, 10) : maxAttempts)) throw err;
      await backoff(attempt, limited ? 3_000 : 700);
    }
  }
}

function form(fields: Record<string, string | number>, chunk?: Uint8Array): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, String(v));
  if (chunk) f.append("chunk", new Blob([chunk as BlobPart], { type: "application/octet-stream" }), "chunk.bin");
  return f;
}

export function sliceBytes(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, Math.min(bytes.length, i + size)));
  return out;
}

export function listHistory(offset = 0) {
  return request<{ entries: HistorySummary[]; more: boolean }>(`/api/history?offset=${offset}`, {}, 3);
}

type Chunk = { revision: number; index: number; total: number; data: string };

function fromBase64(data: string): Uint8Array {
  const bin = atob(data);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function loadSliced<C extends Chunk>(url: string, skip?: (first: C) => boolean): Promise<{ first: C; text: string }> {
  const get = (index: number) => request<C>(`${url}&index=${index}`);
  for (let round = 0; round < 3; round++) {
    const first = await get(0);
    if (skip?.(first)) return { first, text: "" };
    const parts = [fromBase64(first.data)];
    let changed = false;
    for (let i = 1; i < first.total; i++) {
      const next = await get(i);
      if (next.revision !== first.revision) {
        changed = true;
        break;
      }
      parts.push(fromBase64(next.data));
    }
    if (changed) continue;
    const joined = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      joined.set(p, at);
      at += p.length;
    }
    return { first, text: new TextDecoder().decode(joined) };
  }
  throw new HistoryError("Cette diarisation est en cours de modification. Réessayez.", 409, true);
}

export async function loadHistoryEntry(id: string): Promise<HistoryEntry> {
  return JSON.parse((await loadSliced<Chunk>(`/api/history?id=${encodeURIComponent(id)}`)).text) as HistoryEntry;
}

/** `check` carries the nonce and viewer tag of a request from Murmure. */
export function listMarkdownFiles(offset: number, check = "") {
  return request<{ files: MarkdownSummary[]; more: boolean; viewer?: string }>(`/api/markdown?offset=${offset}${check}`, {}, 3);
}

/** Above `maxBytes`, only the summary is read. */
export async function loadMarkdownFile(id: string, check = "", maxBytes = Infinity): Promise<{ file: MarkdownSummary; content: string }> {
  const { first, text } = await loadSliced<Chunk & { file: MarkdownSummary }>(
    `/api/markdown?id=${encodeURIComponent(id)}${check}`,
    (c) => c.file.size > maxBytes,
  );
  return { file: first.file, content: text };
}

export async function saveHistoryEntry(entry: HistoryEntry, create: boolean, keepalive = false): Promise<HistorySummary> {
  const bytes = new TextEncoder().encode(JSON.stringify(entry));
  if (bytes.length > HISTORY_MAX_BYTES) {
    throw new HistoryError("Diarisation trop volumineuse pour l’historique.", 422, false);
  }
  const sizes = [HISTORY_WRITE_BYTES, CHUNK_RETRY_BYTES, MIN_UPLOAD_BYTES];
  let sizeIndex = 0;
  let incomplete = 0;
  for (;;) {
    const chunks = sliceBytes(bytes, sizes[sizeIndex]!);
    const transferId = newHistoryId("tr");
    try {
      let summary: HistorySummary | null = null;
      for (let index = 0; index < chunks.length; index++) {
        const body = form(
          { action: "save", id: entry.id, transferId, index, total: chunks.length, mode: create ? "create" : "update" },
          chunks[index],
        );
        const res = await request<{ entry: HistorySummary | null }>("/api/history", {
          method: "POST",
          body,
          keepalive: keepalive && chunks.length === 1 && bytes.length < KEEPALIVE_BYTES,
        });
        summary = res.entry;
        if (summary) return summary;
      }
      throw new HistoryError("Enregistrement de l’historique incomplet.", 500, true);
    } catch (err) {
      const status = err instanceof HistoryError || err instanceof GatewayError ? err.status : 0;
      if (status === 413 && sizeIndex < sizes.length - 1) {
        sizeIndex += 1;
        continue;
      }
      if (err instanceof HistoryError && err.code === "incomplete" && incomplete++ < 1) continue;
      throw err;
    }
  }
}

export async function deleteHistoryEntry(id: string): Promise<void> {
  await request("/api/history", { method: "POST", body: form({ action: "delete", id }) });
}
