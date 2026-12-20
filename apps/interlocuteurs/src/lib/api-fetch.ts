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

const DEFAULT_AUTHORIZE =
  "https://cursor.com/api/apps-gate/authorize?login=grok&apex=apps.grok.bot&slug=interlocuteurs&return_to=%2Fmobile";

/** Last authorize URL seen from a gate 302/HTML — used by reconnect. */
let lastAuthorizeUrl: string | null = null;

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

/** Force return_to back to the phone surface after Cursor auth. */
export function authorizeUrlForMobile(raw: string): string {
  try {
    const u = new URL(raw, "https://cursor.com");
    if (!isAppsGateAuthorizeUrl(u.href)) return DEFAULT_AUTHORIZE;
    u.searchParams.set("return_to", "/mobile");
    if (!u.searchParams.get("login")) u.searchParams.set("login", "grok");
    if (!u.searchParams.get("apex")) u.searchParams.set("apex", "apps.grok.bot");
    if (!u.searchParams.get("slug")) u.searchParams.set("slug", "interlocuteurs");
    return u.toString();
  } catch {
    return DEFAULT_AUTHORIZE;
  }
}

export function rememberAuthorizeUrl(url: string | null | undefined): void {
  if (!url || !isAppsGateAuthorizeUrl(url)) return;
  lastAuthorizeUrl = authorizeUrlForMobile(url);
}

export function extractAuthorizeUrlFromHtml(html: string): string | null {
  const href =
    html.match(
      /href=["'](https:\/\/cursor\.com\/api\/apps-gate\/authorize[^"']+)["']/i,
    )?.[1] ||
    html.match(
      /(https:\/\/cursor\.com\/api\/apps-gate\/authorize\?[^"'<\s]+)/i,
    )?.[1];
  if (!href) return null;
  const decoded = href.replace(/&amp;/g, "&");
  return isAppsGateAuthorizeUrl(decoded) ? authorizeUrlForMobile(decoded) : null;
}

function throwAuthRedirect(res: Response): never {
  const loc = res.headers.get("location");
  if (loc && isAppsGateAuthorizeUrl(loc)) {
    rememberAuthorizeUrl(loc);
    throw new AuthSessionError(AUTH_SESSION_MESSAGE, authorizeUrlForMobile(loc));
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

export async function apiFetch(
  input: RequestInfo | URL,
  init: ApiFetchInit = {},
): Promise<Response> {
  const { timeoutMs, ...rest } = init;
  const headers = apiHeaders(rest.headers);
  let res: Response;
  const ac =
    timeoutMs && timeoutMs > 0 ? new AbortController() : null;
  const timer =
    ac &&
    setTimeout(() => {
      ac.abort();
    }, timeoutMs);
  try {
    res = await fetch(input, {
      ...rest,
      headers,
      credentials: "include",
      cache: rest.cache ?? "no-store",
      redirect: rest.redirect ?? "manual",
      signal: ac?.signal ?? rest.signal,
    });
  } catch (err) {
    if (ac?.signal.aborted) {
      throw new Error(
        "Délai dépassé en attendant le serveur (réseau ou conversion). Gardez l’écran allumé et réessayez.",
      );
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (res.type === "opaqueredirect" || res.status === 0) {
    throw new AuthSessionError();
  }
  if (res.status >= 300 && res.status < 400) {
    throwAuthRedirect(res);
  }
  return res;
}

/**
 * Full Cursor apps-gate authorize, then return to /mobile.
 * Prefer this over a bare reload — reload alone often keeps a dead cookie jar
 * on iPhone Safari / home-screen PWA.
 */
export function reopenPrivateAppSession(returnPath = "/mobile"): void {
  if (typeof window === "undefined") return;
  const path =
    returnPath.startsWith("/") && !returnPath.startsWith("//")
      ? returnPath
      : "/mobile";
  const fromGate = lastAuthorizeUrl
    ? authorizeUrlForMobile(
        (() => {
          try {
            const u = new URL(lastAuthorizeUrl);
            u.searchParams.set("return_to", path);
            return u.toString();
          } catch {
            return lastAuthorizeUrl;
          }
        })(),
      )
    : null;
  const fallback = (() => {
    try {
      const u = new URL(DEFAULT_AUTHORIZE);
      u.searchParams.set("return_to", path);
      return u.toString();
    } catch {
      return DEFAULT_AUTHORIZE;
    }
  })();
  const target = fromGate || fallback;
  try {
    window.location.assign(target);
  } catch {
    window.location.href = target;
  }
}
