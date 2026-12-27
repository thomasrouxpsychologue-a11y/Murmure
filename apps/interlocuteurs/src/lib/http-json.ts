import { AuthSessionError, extractAuthorizeUrlFromHtml } from "./api-fetch";

function looksLikeHtml(contentType: string, rawBody: string): boolean {
  if (/text\/html|application\/xhtml\+xml/i.test(contentType)) return true;
  const head = rawBody.slice(0, 256).trimStart();
  return /^<!DOCTYPE\s+html/i.test(head) || /^<html[\s>]/i.test(head) || /^<head[\s>]/i.test(head) || /^<body[\s>]/i.test(head);
}

function looksLikePrivateGateHtml(rawBody: string): boolean {
  return /apps-gate\/authorize|\/__cursor\/sign-in|Open this app|An app made with (Cursor|Grok)|sign_in_required|Completing sign-in|Signing in to Cursor/i.test(rawBody);
}

/** A response the app did not produce as JSON (gateway page, 413, cut request). */
export class GatewayError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "GatewayError";
  }
}

/**
 * Parse a JSON API body. Sign-in pages become AuthSessionError; any other
 * non-JSON body becomes a GatewayError carrying the status.
 */
export async function readJsonResponse<T>(res: Response, fallbackError: string): Promise<T> {
  const contentType = res.headers.get("content-type") || "";
  const rawBody = await res.text();

  if (res.status === 401 || res.status === 403) {
    throw new AuthSessionError("Session Cursor expirée — rouvrez l’app depuis Cursor puis réessayez.");
  }

  if (looksLikeHtml(contentType, rawBody)) {
    const authorize = extractAuthorizeUrlFromHtml(rawBody) || undefined;
    if (authorize || looksLikePrivateGateHtml(rawBody)) {
      throw new AuthSessionError(
        "Réponse HTML inattendue du serveur. Si l’app est privée, rouvrez-la depuis Cursor puis réessayez.",
        authorize,
      );
    }
  } else {
    try {
      return JSON.parse(rawBody) as T;
    } catch {
      /* fall through to gateway handling */
    }
  }

  if (res.status === 413) {
    throw new GatewayError("Fichier trop lourd pour un seul envoi (413).", 413);
  }
  if (res.status === 502 || res.status === 504 || res.status === 524) {
    throw new GatewayError(`Le serveur a coupé la requête (${res.status}). Réessayez dans un moment.`, res.status);
  }
  throw new GatewayError(
    res.ok ? "Réponse serveur illisible." : `${fallbackError} (${res.status})`,
    res.ok ? 502 : res.status,
  );
}
