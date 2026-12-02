/**
 * Safari iOS / Chrome often abort in-flight fetches when the tab is
 * backgrounded or the screen locks. Treat those as transient, not fatal.
 */

export function isTransientNetworkError(err: unknown): boolean {
  if (err == null) return false;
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

/** Resolve when the page is visible again (or immediately if already visible). */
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
 * Run an async upload; on transient network failure, wait (esp. if backgrounded)
 * and retry silently. Only throws after all attempts fail.
 */
export async function withBackgroundRetries<T>(
  run: (attempt: number) => Promise<T>,
  opts?: {
    maxAttempts?: number;
    onWaiting?: (info: { attempt: number; hidden: boolean; reason: string }) => void;
  },
): Promise<T> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 8);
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
        await sleep(Math.min(8000, 500 * 2 ** (attempt - 1)));
        // If we went background during backoff, wait for return.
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
    : new Error("Échec réseau après plusieurs essais.");
}
