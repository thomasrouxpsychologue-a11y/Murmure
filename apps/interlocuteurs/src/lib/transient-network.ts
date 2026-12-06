/**
 * Safari iOS often aborts in-flight fetches when the tab backgrounds or
 * the screen locks ("Load failed"). Treat those as transient, not fatal.
 *
 * Never treat auth / private-app session failures as flaky network — those
 * need the reconnect CTA, not silent upload retries that burn parts.
 */

export function isTransientNetworkError(err: unknown): boolean {
  if (err == null) return false;
  if (
    err instanceof Error &&
    (err.name === "AuthSessionError" ||
      /Session Cursor|Réponse HTML inattendue|cookies bloqués|auth_session/i.test(
        err.message,
      ))
  ) {
    return false;
  }
  if (typeof DOMException !== "undefined" && err instanceof DOMException) {
    if (err.name === "AbortError" || err.name === "TimeoutError") return true;
  }
  if (err instanceof TypeError) return true; // "Failed to fetch" / "Load failed"
  const msg = err instanceof Error ? err.message : String(err);
  return /failed to fetch|load failed|networkerror|network connection was lost|the internet connection appears to be offline|aborted|abort|timeout|timed out|econnreset|econnrefused|fetch failed|cancelled|canceled|quiesced|connexion.*(perdue|interrompue)|réseau/i.test(
    msg,
  );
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

/**
 * Retry an async upload on transient network failure (esp. Safari background).
 */
export async function withBackgroundRetries<T>(
  run: (attempt: number) => Promise<T>,
  opts?: {
    maxAttempts?: number;
    onWaiting?: (info: { attempt: number; hidden: boolean; reason: string }) => void;
  },
): Promise<T> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 6);
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await run(attempt);
    } catch (err) {
      lastErr = err;
      const transient = isTransientNetworkError(err);
      if (!transient || attempt >= maxAttempts) throw err;
      const hidden = isDocumentHidden();
      const reason =
        err instanceof Error ? err.message : "connexion interrompue";
      opts?.onWaiting?.({ attempt, hidden, reason });
      if (hidden) {
        await waitUntilVisible();
        await sleep(400);
      } else {
        await sleep(Math.min(6000, 400 * 2 ** (attempt - 1)));
        if (isDocumentHidden()) {
          opts?.onWaiting?.({ attempt, hidden: true, reason });
          await waitUntilVisible();
          await sleep(400);
        }
      }
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("Échec réseau après plusieurs essais. Gardez l’écran allumé et réessayez.");
}
