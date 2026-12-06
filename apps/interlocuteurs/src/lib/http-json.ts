import { AuthSessionError } from "./api-fetch";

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
    throw new AuthSessionError(
      "Session Cursor expirée — rouvrez l’app depuis Cursor puis réessayez.",
    );
  }

  if (looksLikeHtml(contentType, rawBody)) {
    throw new AuthSessionError(
      "Réponse HTML inattendue du serveur. Si l’app est privée, rouvrez-la depuis Cursor puis réessayez.",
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
      throw new Error(`Serveur indisponible (${res.status}). Réessayez dans un moment.`);
    }

    throw new Error(
      res.ok ? "Réponse serveur illisible." : `${fallbackError} (${res.status})`,
    );
  }
}
