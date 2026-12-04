/** Safari can hang on IndexedDB after an OOM tab crash. Never block the UI forever. */

export async function withIdbTimeout<T>(
  work: () => Promise<T>,
  ms = 2500,
  label = "IndexedDB",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timeout (${ms}ms)`));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
