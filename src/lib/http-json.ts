export async function readJsonResponse<T>(
  res: Response,
  fallbackError: string,
): Promise<T> {
  const rawBody = await res.text();

  try {
    return JSON.parse(rawBody) as T;
  } catch {
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        "Session Cursor expirée — rouvrez l’app depuis Cursor puis réessayez.",
      );
    }

    if (res.status === 413) {
      throw new Error(
        "Charge utile trop volumineuse (HTTP 413). Réduisez le texte envoyé — Murmure n’accepte plus d’audio.",
      );
    }

    const contentType = res.headers.get("content-type") || "";
    const looksHtml =
      /text\/html|application\/xhtml\+xml/i.test(contentType) ||
      /^\s*</.test(rawBody);

    if (looksHtml) {
      throw new Error(
        "Réponse HTML inattendue du serveur. Si l’app est privée, rouvrez-la depuis Cursor puis réessayez.",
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
