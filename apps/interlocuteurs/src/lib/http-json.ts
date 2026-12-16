import {
  AuthSessionError,
  extractAuthorizeUrlFromHtml,
  rememberAuthorizeUrl,
} from "./api-fetch";

function looksLikeHtml(contentType: string, rawBody: string): boolean {
  if (/text\/html|application\/xhtml\+xml/i.test(contentType)) return true;
  const head = rawBody.slice(0, 256).trimStart();
  return (
    /^<!DOCTYPE\s+html/i.test(head) ||
    /^<html[\s>]/i.test(head) ||
    /^<head[\s>]/i.test(head) ||
    /^<body[\s>]/i.test(head) ||
    /<(?:title|script|meta)\b/i.test(head)
  );
}

function looksLikePrivateGateHtml(rawBody: string): boolean {
  return /apps-gate\/authorize|Open this app|An app made with Cursor|sign_in_required|Completing sign-in|Signing in to Cursor/i.test(
    rawBody,
  );
}

/**
 * Parse a JSON API body. Private Cursor gates often return login HTML (200/302)
 * when the session cookie is missing — never let that reach JSON.parse callers.
 *
 * App routes also answer JSON 401/403 when requireIdentity fails. Treat those
 * as AuthSessionError so the phone reconnect CTA + auto-retry fire — never as
 * a silent "unauthorized" / OpenAI-off false negative.
 */
export async function readJsonResponse<T>(
  res: Response,
  fallbackError: string,
): Promise<T> {
  const contentType = res.headers.get("content-type") || "";
  const rawBody = await res.text();

  if (res.status === 401 || res.status === 403) {
    // Platform POST gate often returns {"error":"sign_in_required"}; our routes
    // return JSON 401/403 when requireIdentity fails. Always treat as session loss.
    throw new AuthSessionError(
      "Session Cursor expirée — rouvrez l’app depuis Cursor puis réessayez.",
    );
  }

  if (looksLikeHtml(contentType, rawBody)) {
    const authorize = extractAuthorizeUrlFromHtml(rawBody) || undefined;
    if (authorize) rememberAuthorizeUrl(authorize);
    if (authorize || looksLikePrivateGateHtml(rawBody)) {
      throw new AuthSessionError(
        "Réponse HTML inattendue du serveur. Si l’app est privée, rouvrez-la depuis Cursor puis réessayez.",
        authorize,
      );
    }
    // Non-auth HTML (CDN/gateway error page) — do not pretend it is a session issue.
    throw new Error(
      res.status === 413
        ? "Fichier trop lourd pour un seul envoi (413). Nouvel essai avec découpage…"
        : `Réponse HTML du serveur (${res.status || "?"} — pas JSON). Réessayez dans un moment.`,
    );
  }

  try {
    return JSON.parse(rawBody) as T;
  } catch {
    if (res.status === 413) {
      throw new Error(
        "Fichier trop lourd pour un seul envoi (413). Nouvel essai avec découpage…",
      );
    }

    const gateway =
      res.status === 502 ||
      res.status === 503 ||
      res.status === 504 ||
      res.status === 524;

    if (!res.ok && gateway) {
      throw new Error(
        res.status === 502 || res.status === 504 || res.status === 524
          ? `Le serveur a coupé la requête (${res.status}) — souvent un délai trop long sur un gros Plaud. Réimportez : l’app découpe maintenant en requêtes courtes.`
          : `Serveur indisponible (${res.status}). Réessayez dans un moment.`,
      );
    }

    throw new Error(
      res.ok ? "Réponse serveur illisible." : `${fallbackError} (${res.status})`,
    );
  }
}
