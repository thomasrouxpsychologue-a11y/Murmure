/**
 * Official Plaud MCP (https://mcp.plaud.ai/mcp). Lists recordings and asks
 * for a temporary audio download. No unofficial Plaud web API.
 */

import { DiarizeError } from "./diarize-error";
import { plaudAccessToken, rememberPlaudLabel } from "./plaud-oauth";
import {
  parseAccountLabel,
  parseDownload,
  parseRecordingList,
  parseToolPayload,
  type PlaudDownload,
  type PlaudRecording,
} from "./plaud-parse";

const MCP = "https://mcp.plaud.ai/mcp";

type Rpc = { result?: unknown; error?: { message?: string; code?: number } };

function parseRpc(raw: string): Rpc {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as Rpc;
  const data = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
    .pop();
  if (!data) throw new DiarizeError("Réponse Plaud illisible.", 502, true);
  return JSON.parse(data) as Rpc;
}

async function mcpCall(token: string, session: string | null, body: unknown): Promise<{ rpc: Rpc; session: string | null }> {
  const res = await fetch(MCP, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-03-26",
      ...(session ? { "mcp-session-id": session } : {}),
    },
    body: JSON.stringify(body),
  });
  const nextSession = res.headers.get("mcp-session-id") || session;
  const raw = await res.text();
  if (res.status === 401) throw new DiarizeError("La session Plaud a expiré. Reconnectez le compte.", 401, false, "plaud_auth");
  if (!res.ok) throw new DiarizeError("Plaud est momentanément indisponible.", 502, true);
  return { rpc: parseRpc(raw), session: nextSession };
}

async function withSession<T>(sub: string, run: (call: (method: string, params?: unknown) => Promise<unknown>) => Promise<T>): Promise<T> {
  const token = await plaudAccessToken(sub);
  const started = await mcpCall(token, null, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "interlocuteurs", version: "1" } },
  });
  if (started.rpc.error) throw new DiarizeError("Connexion Plaud refusée.", 502, true);
  await mcpCall(token, started.session, { jsonrpc: "2.0", method: "notifications/initialized" });
  let nextId = 2;
  const call = async (method: string, params?: unknown) => {
    const { rpc } = await mcpCall(token, started.session, { jsonrpc: "2.0", id: nextId++, method, params });
    if (rpc.error) throw new DiarizeError(rpc.error.message || "Plaud a refusé la demande.", 502, true);
    return rpc.result;
  };
  return run(call);
}

async function toolNames(call: (method: string, params?: unknown) => Promise<unknown>): Promise<Set<string>> {
  const listed = (await call("tools/list", {})) as { tools?: { name?: string }[] };
  return new Set((listed.tools ?? []).map((tool) => tool.name).filter((name): name is string => Boolean(name)));
}

async function callTool(call: (method: string, params?: unknown) => Promise<unknown>, name: string, args: Record<string, unknown>) {
  const result = await call("tools/call", { name, arguments: args });
  const rec = result && typeof result === "object" ? (result as { isError?: boolean }) : null;
  const payload = parseToolPayload(result);
  if (rec?.isError) {
    const message = typeof payload === "string" ? payload : "Plaud a refusé la demande.";
    throw new DiarizeError(message.slice(0, 240), 502, true);
  }
  return payload;
}

export async function plaudAccount(sub: string): Promise<string | null> {
  return withSession(sub, async (call) => {
    const names = await toolNames(call);
    if (!names.has("get_current_user")) return null;
    const label = parseAccountLabel(await callTool(call, "get_current_user", {}));
    await rememberPlaudLabel(sub, label);
    return label;
  });
}

export async function listPlaudRecordings(sub: string): Promise<PlaudRecording[]> {
  return withSession(sub, async (call) => {
    const names = await toolNames(call);
    const out: PlaudRecording[] = [];
    const seen = new Set<string>();
    if (names.has("list_recordings")) {
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const payload = await callTool(call, "list_recordings", { limit: 50, ...(cursor ? { cursor } : {}) });
        const parsed = parseRecordingList(payload);
        for (const item of parsed.recordings) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          out.push(item);
        }
        if (!parsed.next || parsed.next === cursor) break;
        cursor = parsed.next;
      }
      return out;
    }
    if (!names.has("list_files")) throw new DiarizeError("Plaud ne permet pas de lister les enregistrements.", 502, false);
    for (let page = 1; page <= 10; page++) {
      const payload = await callTool(call, "list_files", { page, page_size: 50 });
      const parsed = parseRecordingList(payload);
      if (!parsed.recordings.length) break;
      for (const item of parsed.recordings) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
      if (parsed.recordings.length < 50) break;
    }
    return out;
  });
}

export async function plaudRecordingDownload(sub: string, fileId: string): Promise<PlaudDownload & { name: string }> {
  if (!/^[A-Za-z0-9._:-]{4,120}$/.test(fileId)) throw new DiarizeError("Enregistrement Plaud invalide.", 400);
  return withSession(sub, async (call) => {
    const names = await toolNames(call);
    let payload: unknown = null;
    if (names.has("get_recording")) payload = await callTool(call, "get_recording", { file_id: fileId, include_downloads: true });
    else if (names.has("get_file")) payload = await callTool(call, "get_file", { file_id: fileId, id: fileId });
    else throw new DiarizeError("Plaud ne permet pas de télécharger cet enregistrement.", 502, false);
    const download = parseDownload(payload);
    if (!download) throw new DiarizeError("L’audio de cet enregistrement Plaud n’est pas disponible.", 404);
    const listed = parseRecordingList({ items: [payload] }).recordings[0];
    return { ...download, name: download.name || listed?.name || "Enregistrement Plaud" };
  });
}
