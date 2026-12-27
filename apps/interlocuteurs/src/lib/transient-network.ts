/**
 * Safari iOS often aborts in-flight fetches when the tab backgrounds or
 * the screen locks ("Load failed"). Treat those as transient, not fatal.
 */

import { GatewayError } from "./http-json";

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530);
}

export function isTransientNetworkError(err: unknown): boolean {
  if (err == null) return false;
  if (
    err instanceof Error &&
    (err.name === "AuthSessionError" ||
      /Session Cursor|Réponse HTML inattendue|cookies bloqués|auth_session/i.test(err.message))
  ) {
    return false;
  }
  if (err instanceof GatewayError) return isRetryableStatus(err.status);
  if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) return true;
  if (err instanceof TypeError) return true; // "Failed to fetch" / "Load failed"
  const msg = err instanceof Error ? err.message : String(err);
  return /failed to fetch|load failed|networkerror|network connection was lost|the internet connection appears to be offline|aborted|timeout|timed out|econnreset|fetch failed|cancelled|canceled/i.test(msg);
}

export function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export function waitUntilVisible(): Promise<void> {
  if (typeof document === "undefined") return Promise.resolve();
  if (document.visibilityState === "visible") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      if (document.visibilityState === "visible") {
        document.removeEventListener("visibilitychange", done);
        window.removeEventListener("pageshow", done);
        resolve();
      }
    };
    document.addEventListener("visibilitychange", done);
    window.addEventListener("pageshow", done);
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait before retrying; while the page is hidden, wait for it to return. */
export async function backoff(attempt: number, baseMs = 600): Promise<void> {
  if (isDocumentHidden()) {
    await waitUntilVisible();
    await sleep(400);
    return;
  }
  await sleep(Math.min(15_000, baseMs * 2 ** (attempt - 1)) + Math.random() * 300);
  if (isDocumentHidden()) await waitUntilVisible();
}

export async function withBackgroundRetries<T>(
  run: (attempt: number) => Promise<T>,
  opts: { maxAttempts?: number; onWaiting?: (info: { attempt: number; hidden: boolean; reason: string }) => void } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 4);
  for (let attempt = 1; ; attempt++) {
    try {
      return await run(attempt);
    } catch (err) {
      if (!isTransientNetworkError(err) || attempt >= maxAttempts) throw err;
      opts.onWaiting?.({
        attempt,
        hidden: isDocumentHidden(),
        reason: err instanceof Error ? err.message : "connexion interrompue",
      });
      await backoff(attempt);
    }
  }
}
