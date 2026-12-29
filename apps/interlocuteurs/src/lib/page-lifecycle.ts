/**
 * Follows the page through hidden and suspended periods while an import runs,
 * and keeps the screen awake where the browser allows it.
 */

import { isDocumentHidden } from "./transient-network";

const TICK_MS = 1_000;
/** A timer this late means the browser froze the page. */
const FROZEN_MS = 6_000;
/** After this long away, requests sent before are unlikely to answer. */
const STALE_MS = 10_000;
/** Failures right after coming back still come from the interruption. */
const GRACE_MS = 5_000;

export type PageWatch = {
  /** Changes each time the page is hidden or frozen. */
  epoch: () => number;
  /** Whether a request begun at `epoch` lived through an interruption. */
  interrupted: (epoch: number) => boolean;
  /** Aborts once requests in flight are considered stale. */
  stale: () => AbortSignal;
  stop: () => void;
};

export function watchPage(onReturn: () => void): PageWatch {
  let stale = new AbortController();
  if (typeof document === "undefined") {
    return { epoch: () => 0, interrupted: () => false, stale: () => stale.signal, stop: () => undefined };
  }
  let epoch = 0;
  let awaySince = isDocumentHidden() ? Date.now() : 0;
  let backAt = 0;
  let lastTick = Date.now();

  const back = (away: number) => {
    awaySince = 0;
    backAt = Date.now();
    lastTick = backAt;
    if (away >= STALE_MS) {
      const old = stale;
      stale = new AbortController();
      old.abort();
    }
    onReturn();
  };
  const check = () => {
    const now = Date.now();
    const gap = now - lastTick;
    lastTick = now;
    if (isDocumentHidden()) {
      if (!awaySince) {
        awaySince = now;
        epoch += 1;
      }
      return;
    }
    if (awaySince) back(now - awaySince);
    else if (gap >= FROZEN_MS) {
      epoch += 1;
      back(gap);
    }
  };
  const hide = () => {
    if (awaySince) return;
    awaySince = Date.now();
    epoch += 1;
  };
  const timer = setInterval(check, TICK_MS);
  document.addEventListener("visibilitychange", check);
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", check);
  return {
    epoch: () => epoch,
    interrupted: (at) => {
      check();
      return at !== epoch || isDocumentHidden() || Date.now() - backAt < GRACE_MS;
    },
    stale: () => stale.signal,
    stop: () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", check);
    },
  };
}

type Sentinel = { released?: boolean; release: () => Promise<void> };

/** Hold a screen wake lock until the returned function is called. */
export function holdScreenAwake(): () => void {
  const api = (navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<Sentinel> } }).wakeLock;
  if (!api?.request) return () => undefined;
  let lock: Sentinel | null = null;
  let asking = false;
  let held = true;
  const drop = (s: Sentinel | null) => void s?.release().catch(() => undefined);
  // The browser drops the lock whenever the page is hidden.
  const acquire = async () => {
    if (!held || asking || isDocumentHidden() || (lock && !lock.released)) return;
    asking = true;
    try {
      const next = await api.request("screen");
      if (held) lock = next;
      else drop(next);
    } catch {
      /* refused, e.g. low power mode */
    } finally {
      asking = false;
    }
  };
  const again = () => void acquire();
  document.addEventListener("visibilitychange", again);
  window.addEventListener("pageshow", again);
  again();
  return () => {
    held = false;
    document.removeEventListener("visibilitychange", again);
    window.removeEventListener("pageshow", again);
    drop(lock);
    lock = null;
  };
}
