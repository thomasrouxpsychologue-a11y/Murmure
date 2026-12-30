/**
 * Follows the page through hidden and suspended periods while an import runs,
 * and keeps the screen awake where the browser allows it.
 */

import { isAppleWebKit } from "./audio-file";
import { isDocumentHidden } from "./transient-network";

const TICK_MS = 1_000;
/** A timer this late means the browser froze the page. */
const FROZEN_MS = 8_000;
/** Time left to requests sent before the freeze, which may still answer. */
const STALE_GRACE_MS = 4_000;
/** Failures right after coming back still come from the interruption. */
const GRACE_MS = 8_000;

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
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { epoch: () => 0, interrupted: () => false, stale: () => stale.signal, stop: () => undefined };
  }
  let epoch = 0;
  let away = isDocumentHidden();
  let frozen = false;
  let backAt = 0;
  let lastTick = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const back = () => {
    away = false;
    backAt = Date.now();
    // Safari may never answer a request sent before the screen locked.
    if (frozen && isAppleWebKit()) {
      const old = stale;
      stale = new AbortController();
      clearTimeout(timer);
      timer = setTimeout(() => old.abort(), STALE_GRACE_MS);
    }
    frozen = false;
    onReturn();
  };
  const hide = () => {
    if (away) return;
    away = true;
    epoch += 1;
  };
  const check = () => {
    const now = Date.now();
    const gap = now - lastTick;
    lastTick = now;
    if (gap >= FROZEN_MS) frozen = true;
    if (isDocumentHidden()) return hide();
    if (away) back();
    else if (frozen) {
      epoch += 1;
      back();
    }
  };
  const tick = setInterval(check, TICK_MS);
  document.addEventListener("visibilitychange", check);
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", check);
  window.addEventListener("focus", check);
  return {
    epoch: () => epoch,
    interrupted: (at) => {
      check();
      return at !== epoch || isDocumentHidden() || Date.now() - backAt < GRACE_MS;
    },
    stale: () => stale.signal,
    stop: () => {
      clearInterval(tick);
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("focus", check);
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
