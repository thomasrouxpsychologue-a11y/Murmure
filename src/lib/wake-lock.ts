/**
 * Keep the screen awake during long imports so iOS/Android don't suspend the tab.
 * Wake Lock is released on lock — we re-acquire on visibility / pageshow / resume.
 */

export async function withScreenWakeLock<T>(fn: () => Promise<T>): Promise<T> {
  if (typeof navigator === "undefined" || typeof document === "undefined") {
    return fn();
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let lock: any = null;

  const acquire = async () => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const wl = (navigator as any).wakeLock;
      if (!wl?.request) return;
      if (document.visibilityState !== "visible") return;
      lock = await wl.request("screen");
    } catch {
      // Permission denied / unsupported — import still runs.
    }
  };

  await acquire();

  // Debounce re-acquire — Safari fires visibility/pageshow in bursts.
  let acquireTimer: ReturnType<typeof setTimeout> | null = null;
  const onVisibility = () => {
    if (document.visibilityState !== "visible") return;
    if (lock && !lock.released) return;
    if (acquireTimer) clearTimeout(acquireTimer);
    acquireTimer = setTimeout(() => {
      acquireTimer = null;
      void acquire();
    }, 250);
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pageshow", onVisibility);
  // Page Lifecycle: resume after freeze (Chrome / some Android).
  document.addEventListener("resume", onVisibility as EventListener);

  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    e.returnValue = "";
  };
  window.addEventListener("beforeunload", onBeforeUnload);

  try {
    return await fn();
  } finally {
    if (acquireTimer) clearTimeout(acquireTimer);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pageshow", onVisibility);
    document.removeEventListener("resume", onVisibility as EventListener);
    window.removeEventListener("beforeunload", onBeforeUnload);
    try {
      if (lock && !lock.released) await lock.release();
    } catch {
      // ignore
    }
    lock = null;
  }
}
