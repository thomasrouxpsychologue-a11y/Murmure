/**
 * One time budget shared by every step of a server request, so the app always
 * answers before the host would cut the request with a 502.
 */

import { REQUEST_BUDGET_MS } from "./audio-limits";

/** Time kept after the work of a request to store and send its result. */
const REPLY_RESERVE_MS = 500;

export type RequestBudget = {
  /** Moment by which the response must leave. */
  readonly end: number;
  /** Moment by which transcription and voice work must stop. */
  readonly workEnd: number;
  /** Milliseconds of work left, never negative. */
  left: () => number;
};

export function startBudget(totalMs = REQUEST_BUDGET_MS, now = Date.now()): RequestBudget {
  const end = now + totalMs;
  const workEnd = end - REPLY_RESERVE_MS;
  return { end, workEnd, left: () => Math.max(0, workEnd - Date.now()) };
}

/** The value of `work`, or `late()` once `deadline` has passed. */
export async function beforeDeadline<T>(work: Promise<T>, deadline: number, late: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(late()), Math.max(0, deadline - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
