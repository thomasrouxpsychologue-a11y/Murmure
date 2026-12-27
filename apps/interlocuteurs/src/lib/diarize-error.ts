/** Failure with an HTTP status and whether the client should retry it. */
export class DiarizeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable = false,
    readonly code?: string,
  ) {
    super(message);
    this.name = "DiarizeError";
  }
}
