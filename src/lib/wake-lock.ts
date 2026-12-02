/**
 * Keep the screen awake during long imports so iOS/Android don't suspend the tab.
 */

export async function withScreenWakeLock<T>(fn: () => Promise<T>): Promise<T> {
  if (typeof navigator === "undefined" || typeof document === "undefined") {
    return fn();
  }

  // Use the platform WakeLock when available (Safari iOS 16.4+).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let lock: any = null;

  const acquire = async () => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const wl = (navigator as any).wakeLock;
      if (!wl?.request) return;
      lock = await wl.request("screen");
    } catch {
      // Permission denied / unsupported — import still runs.
    }
  };

  await acquire();

  const onVisibility = () => {
    if (document.visibilityState === "visible") {
      if (!lock || lock.released) {
        void acquire();
      }
    }
  };
  document.addEventListener("visibilitychange", onVisibility);

  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    e.returnValue = "";
  };
  window.addEventListener("beforeunload", onBeforeUnload);

  try {
    return await fn();
  } finally {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("beforeunload", onBeforeUnload);
    try {
      if (lock && !lock.released) await lock.release();
    } catch {
      // ignore
    }
    lock = null;
  }
}
