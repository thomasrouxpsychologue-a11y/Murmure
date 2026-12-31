"use client";

import { useCallback, useState } from "react";

/** Pickers whose files are still read from. iOS may drop a picked file once its picker is cleared. */
const kept = new Set<HTMLInputElement>();

/**
 * Hands picked files over with the function that clears their picker. When
 * that function is not called by the time `take` resolves, the picker keeps
 * its value and `key` changes so that a fresh picker takes its place.
 */
export function useKeptPicker() {
  const [key, setKey] = useState(0);
  const pick = useCallback((input: HTMLInputElement, take: (files: File[], clear: () => void) => Promise<void>) => {
    const files = Array.from(input.files ?? []);
    if (!files.length) return;
    let cleared = false;
    const clear = () => {
      cleared = true;
      kept.delete(input);
      input.value = "";
    };
    void take(files, clear).then(() => {
      if (cleared) return;
      kept.add(input);
      setKey((k) => k + 1);
    });
  }, []);
  return { key, pick };
}
