/**
 * Same-origin API fetch for private Cursor apps (iPhone Safari + home-screen PWA).
 * Always send cookies, ask for JSON, and fail fast on auth-gate redirects
 * so login HTML never poisons JSON.parse.
 */

export const AUTH_SESSION_MESSAGE =
  "Session Cursor expirée ou cookies bloqués. Rouvrez l’app depuis Cursor, puis réessayez.";

export class AuthSessionError extends Error {
  readonly code = "auth_session" as const;
  constructor(message = AUTH_SESSION_MESSAGE) {
    super(message);
    this.name = "AuthSessionError";
  }
}

export function isAuthSessionError(err: unknown): boolean {
  if (err instanceof AuthSessionError) return true;
  if (!(err instanceof Error)) return false;
  return /Session Cursor|Réponse HTML inattendue|rouvrez-la depuis Cursor|cookies bloqués|auth_session/i.test(
    err.message,
  );
}

/** Merge Accept: application/json without setting Content-Type (FormData needs its boundary). */
export function apiHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }
  return headers;
}

/**
 * Fetch API routes with credentials + Accept JSON.
 * `redirect: "manual"` avoids following private-app login redirects that turn
 * multipart POSTs into HTML GET responses (and strip the upload body).
 */
export async function apiFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  const headers = apiHeaders(init.headers);
  let res: Response;
  try {
    res = await fetch(input, {
      ...init,
      headers,
      credentials: "include",
      cache: init.cache ?? "no-store",
      redirect: init.redirect ?? "manual",
    });
  } catch (err) {
    throw err;
  }

  if (res.type === "opaqueredirect" || res.status === 0) {
    throw new AuthSessionError();
  }
  if (res.status >= 300 && res.status < 400) {
    throw new AuthSessionError();
  }
  return res;
}

/** Full page reload so Cursor can re-issue the private-app session. */
export function reopenPrivateAppSession(): void {
  if (typeof window === "undefined") return;
  try {
    window.location.reload();
  } catch {
    window.location.assign(window.location.href);
  }
}
