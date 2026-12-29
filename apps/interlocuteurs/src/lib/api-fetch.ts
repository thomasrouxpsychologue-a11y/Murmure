/**
 * Same-origin API fetch for private Cursor apps (iPhone Safari + home-screen PWA).
 * Always send cookies, ask for JSON, and fail fast on auth-gate redirects / HTML
 * so login pages never poison JSON.parse.
 *
 * Gate behavior (unauthenticated, apps.grok.bot):
 * - GET  /api/*  + Sec-Fetch-Mode:cors → 302 Location → cursor.com/.../apps-gate/authorize
 * - GET  /api/*  without Sec-Fetch      → 200 text/html « Open this app »
 * - POST /api/*                        → 401 JSON { error: "sign_in_required" }
 */

export const AUTH_SESSION_MESSAGE =
  "Session Cursor expirée ou cookies bloqués. Rouvrez l’app depuis Cursor, puis réessayez.";

export class AuthSessionError extends Error {
  readonly code = "auth_session" as const;
  readonly authorizeUrl?: string;
  constructor(message = AUTH_SESSION_MESSAGE, authorizeUrl?: string) {
    super(message);
    this.name = "AuthSessionError";
    if (authorizeUrl) this.authorizeUrl = authorizeUrl;
  }
}

export function isAuthSessionError(err: unknown): boolean {
  if (err instanceof AuthSessionError) return true;
  if (!(err instanceof Error)) return false;
  return /Session Cursor|Réponse HTML inattendue|rouvrez-la depuis Cursor|cookies bloqués|auth_session|sign_in_required/i.test(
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

function isAppsGateAuthorizeUrl(url: string): boolean {
  try {
    const u = new URL(url, "https://cursor.com");
    return (
      u.hostname === "cursor.com" &&
      u.pathname.includes("/api/apps-gate/authorize")
    );
  } catch {
    return false;
  }
}

export function extractAuthorizeUrlFromHtml(html: string): string | null {
  const href =
    html.match(/(https:\/\/cursor\.com\/api\/apps-gate\/authorize\?[^"'<\s]+)/i)?.[1] ||
    html.match(/href=["']([^"']*\/__cursor\/sign-in[^"']*)["']/i)?.[1];
  return href ? href.replace(/&amp;/g, "&") : null;
}

/** The gate's own sign-in entry, which mints the state its callback expects. */
export function signInPath(returnPath: string): string {
  const path = returnPath.startsWith("/") && !returnPath.startsWith("//") ? returnPath : "/mobile";
  return `/__cursor/sign-in?return_to=${encodeURIComponent(path)}`;
}

function throwAuthRedirect(res: Response): never {
  const loc = res.headers.get("location");
  if (loc && isAppsGateAuthorizeUrl(loc)) {
    throw new AuthSessionError(AUTH_SESSION_MESSAGE, loc);
  }
  throw new AuthSessionError();
}

/**
 * Fetch API routes with credentials + Accept JSON.
 * Relative URLs only (same-origin cookies). `redirect: "manual"` avoids following
 * the private-app login redirect into HTML (which strips multipart bodies).
 */
export type ApiFetchInit = RequestInit & {
  /** Abort the request if still pending after N ms (Safari “stuck” uploads). */
  timeoutMs?: number;
};

export async function apiFetch(input: RequestInfo | URL, init: ApiFetchInit = {}): Promise<Response> {
  const { timeoutMs, ...rest } = init;
  const headers = apiHeaders(rest.headers);
  const ac = timeoutMs && timeoutMs > 0 ? new AbortController() : null;
  let timedOut = false;
  const timer =
    ac &&
    setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, timeoutMs);
  const outer = rest.signal;
  const forward = () => ac?.abort();
  if (ac && outer) {
    if (outer.aborted) ac.abort();
    else outer.addEventListener("abort", forward, { once: true });
  }
  let res: Response;
  try {
    res = await fetch(input, {
      ...rest,
      headers,
      credentials: "include",
      cache: rest.cache ?? "no-store",
      redirect: rest.redirect ?? "manual",
      signal: ac?.signal ?? rest.signal,
    });
    if (ac && res.type !== "opaqueredirect" && res.status !== 0) {
      // Buffer the body inside the same timeout.
      const body = await res.arrayBuffer();
      res = new Response(res.status === 204 || res.status === 205 ? null : body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    }
  } catch (err) {
    if (timedOut) {
      const e = new Error("Délai dépassé en attendant le serveur (timeout).");
      e.name = "TimeoutError";
      throw e;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    outer?.removeEventListener("abort", forward);
  }

  if (res.type === "opaqueredirect" || res.status === 0) {
    throw new AuthSessionError();
  }
  if (res.status >= 300 && res.status < 400) {
    throwAuthRedirect(res);
  }
  return res;
}

/** Re-run the private-app sign-in and come back to `returnPath`. */
export function reopenPrivateAppSession(returnPath = "/mobile"): void {
  if (typeof window === "undefined") return;
  const host = window.location.hostname;
  const local = host === "localhost" || host === "127.0.0.1";
  const target = local ? returnPath : signInPath(returnPath);
  window.location.assign(target);
}
