"use client";

import { apiFetch } from "./api-fetch";
import { readJsonResponse } from "./http-json";
import type { PlaudRecording } from "./plaud-parse";

export type PlaudStatus = {
  connected: boolean;
  account?: string | null;
  files?: PlaudRecording[];
  error?: string;
};

export type PlaudPull = {
  uploadId: string;
  name: string;
  mime: string;
  size: number;
  sliceBytes: number;
  chunkTotal: number;
  streamed: boolean;
  stagedUntil: number;
  done: boolean;
};

async function plaudJson<T>(input: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(input, { ...init, timeoutMs: 28_000 });
  const json = await readJsonResponse<T & { error?: string }>(res, "Plaud indisponible");
  if (!res.ok) throw new Error(json.error || "Plaud indisponible.");
  return json;
}

export function plaudConnectHref(surface: string): string {
  return `/api/plaud/connect?return=${encodeURIComponent(surface)}`;
}

export function readPlaudStatus(): Promise<PlaudStatus> {
  return plaudJson<PlaudStatus>("/api/plaud");
}

export function readPlaudFiles(): Promise<PlaudStatus> {
  return plaudJson<PlaudStatus>("/api/plaud?action=files");
}

export function disconnectPlaudAccount(): Promise<PlaudStatus> {
  return plaudJson<PlaudStatus>("/api/plaud", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "disconnect" }),
  });
}

async function postPull(body: Record<string, unknown>): Promise<PlaudPull> {
  return plaudJson<PlaudPull>("/api/plaud", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function pullPlaudRecording(
  fileId: string,
  onProgress?: (msg: string) => void,
  signal?: AbortSignal,
): Promise<PlaudPull> {
  let state = await postPull({ action: "pull", fileId });
  while (!state.done) {
    if (signal?.aborted) throw new DOMException("Traitement arrêté.", "AbortError");
    onProgress?.(`Téléchargement Plaud · ${state.stagedUntil}/${state.chunkTotal}…`);
    state = await postPull({ action: "continue", uploadId: state.uploadId });
  }
  return state;
}

export async function feedPlaudSlice(uploadId: string, index: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new DOMException("Traitement arrêté.", "AbortError");
  let state = await postPull({ action: "feed", uploadId, from: index, count: 40 });
  while (state.stagedUntil <= index && !state.done) {
    if (signal?.aborted) throw new DOMException("Traitement arrêté.", "AbortError");
    state = await postPull({ action: "feed", uploadId, from: index, count: 40 });
  }
}
