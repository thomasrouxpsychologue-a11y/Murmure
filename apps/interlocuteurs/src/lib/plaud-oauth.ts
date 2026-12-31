/**
 * Plaud MCP OAuth (authorization code + PKCE, public client).
 * Tokens stay on the server, keyed by the signed-in viewer.
 */

import { createHash, randomBytes } from "node:crypto";
import { sql } from "./db";
import { DiarizeError } from "./diarize-error";

const AUTH = "https://mcp.plaud.ai/authorize";
const TOKEN = "https://mcp.plaud.ai/token";
const REGISTER = "https://mcp.plaud.ai/register";
const REVOKE = "https://mcp.plaud.ai/revoke";

export type PlaudLink = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  clientId: string;
  accountLabel: string | null;
};

function b64url(bytes: Buffer): string {
  return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

const RETURN_PATHS = new Set(["/mobile", "/ipad", "/desktop", "/parametres"]);

export function safeReturnPath(raw: string | null): string {
  if (raw && RETURN_PATHS.has(raw)) return raw;
  return "/mobile";
}

/** Return path stored with a pending Plaud login, without consuming it. */
export async function pendingPlaudReturnPath(state: string): Promise<string | null> {
  if (!state) return null;
  const rows = await sql<{ return_path: string }>(
    "select return_path from plaud_oauth_pending where state = $1",
    [state],
  );
  return rows[0] ? safeReturnPath(rows[0].return_path) : null;
}

/** Drop a pending login (cancel or incomplete callback) and give its return path. */
export async function abandonPlaudLogin(state: string): Promise<string> {
  const path = (await pendingPlaudReturnPath(state)) ?? "/mobile";
  if (state) await sql("delete from plaud_oauth_pending where state = $1", [state]);
  return path;
}

export function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || url.host;
  const proto = (request.headers.get("x-forwarded-proto") || url.protocol.replace(":", "")).split(",")[0]!.trim();
  return `${proto}://${host}`;
}

export function callbackUrl(origin: string): string {
  const url = new URL(origin);
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    throw new DiarizeError("Adresse de retour Plaud refusée.", 400);
  }
  return `${url.origin}/api/plaud/callback`;
}

async function clientIdFor(redirectUri: string): Promise<string> {
  const kept = await sql<{ client_id: string }>("select client_id from plaud_oauth_clients where redirect_uri = $1", [redirectUri]);
  if (kept[0]?.client_id) return kept[0].client_id;
  const res = await fetch(REGISTER, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "Interlocuteurs",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { client_id?: string; error?: string };
  if (!res.ok || !body.client_id) {
    throw new DiarizeError("Plaud n’a pas accepté la connexion de cette app.", 502, true);
  }
  await sql(
    `insert into plaud_oauth_clients (redirect_uri, client_id) values ($1, $2)
     on conflict (redirect_uri) do update set client_id = excluded.client_id`,
    [redirectUri, body.client_id],
  );
  return body.client_id;
}

export async function beginPlaudLogin(sub: string, origin: string, returnPath: string): Promise<string> {
  const redirectUri = callbackUrl(origin);
  const clientId = await clientIdFor(redirectUri);
  const { verifier, challenge } = pkcePair();
  const state = b64url(randomBytes(24));
  await sql("delete from plaud_oauth_pending where created_at < now() - interval '1 hour'");
  await sql(
    `insert into plaud_oauth_pending (state, sub, verifier, redirect_uri, return_path)
     values ($1, $2, $3, $4, $5)`,
    [state, sub, verifier, redirectUri, safeReturnPath(returnPath)],
  );
  const url = new URL(AUTH);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  return url.toString();
}

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
};

async function exchange(body: URLSearchParams): Promise<TokenResponse> {
  const res = await fetch(TOKEN, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok || !json.access_token) {
    throw new DiarizeError("La connexion Plaud a échoué. Réessayez.", 401, false);
  }
  return json;
}

async function saveLink(sub: string, clientId: string, token: TokenResponse, previousRefresh: string | null, label: string | null) {
  const expires = Date.now() + Math.max(60, Number(token.expires_in) || 3600) * 1000;
  await sql(
    `insert into plaud_links (sub, access_token, refresh_token, expires_at, client_id, account_label, updated_at)
     values ($1, $2, $3, to_timestamp($4 / 1000.0), $5, $6, now())
     on conflict (sub) do update set
       access_token = excluded.access_token,
       refresh_token = excluded.refresh_token,
       expires_at = excluded.expires_at,
       client_id = excluded.client_id,
       account_label = coalesce(excluded.account_label, plaud_links.account_label),
       updated_at = now()`,
    [sub, token.access_token, token.refresh_token || previousRefresh, expires, clientId, label],
  );
}

export async function finishPlaudLogin(sub: string, code: string, state: string): Promise<string> {
  const rows = await sql<{ sub: string; verifier: string; redirect_uri: string; return_path: string }>(
    "select sub, verifier, redirect_uri, return_path from plaud_oauth_pending where state = $1",
    [state],
  );
  const pending = rows[0];
  await sql("delete from plaud_oauth_pending where state = $1", [state]);
  if (!pending || pending.sub !== sub) {
    throw new DiarizeError("La connexion Plaud a expiré. Recommencez.", 400);
  }
  const clientId = await clientIdFor(pending.redirect_uri);
  const token = await exchange(
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: pending.redirect_uri,
      client_id: clientId,
      code_verifier: pending.verifier,
    }),
  );
  await saveLink(sub, clientId, token, null, null);
  return safeReturnPath(pending.return_path);
}

export async function readPlaudLink(sub: string): Promise<PlaudLink | null> {
  const rows = await sql<{
    access_token: string;
    refresh_token: string | null;
    expires_at: Date | string;
    client_id: string;
    account_label: string | null;
  }>("select access_token, refresh_token, expires_at, client_id, account_label from plaud_links where sub = $1", [sub]);
  const row = rows[0];
  if (!row) return null;
  return {
    accessToken: row.access_token,
    refreshToken: row.refresh_token,
    expiresAt: new Date(row.expires_at).getTime(),
    clientId: row.client_id,
    accountLabel: row.account_label,
  };
}

export async function plaudAccessToken(sub: string): Promise<string> {
  const link = await readPlaudLink(sub);
  if (!link) throw new DiarizeError("Connectez d’abord votre compte Plaud.", 401, false, "plaud_auth");
  if (link.expiresAt - Date.now() > 60_000) return link.accessToken;
  if (!link.refreshToken) throw new DiarizeError("La session Plaud a expiré. Reconnectez le compte.", 401, false, "plaud_auth");
  const token = await exchange(
    new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: link.refreshToken,
      client_id: link.clientId,
    }),
  );
  await saveLink(sub, link.clientId, token, link.refreshToken, link.accountLabel);
  return token.access_token!;
}

export async function rememberPlaudLabel(sub: string, label: string | null) {
  if (!label) return;
  await sql("update plaud_links set account_label = $2, updated_at = now() where sub = $1", [sub, label.slice(0, 120)]);
}

export async function disconnectPlaud(sub: string) {
  const link = await readPlaudLink(sub);
  await sql("delete from plaud_links where sub = $1", [sub]);
  await sql("delete from plaud_pulls where sub = $1", [sub]);
  if (!link) return;
  try {
    await fetch(REVOKE, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: link.refreshToken || link.accessToken, client_id: link.clientId }),
    });
  } catch {
    /* local sign-out still stands */
  }
}
