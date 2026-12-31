/** Failure with an HTTP status and whether the client should retry it. */
export class DiarizeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable = false,
    readonly code?: string,
    /** The file alone exceeds the shared budget, so waiting will not help. */
    readonly alone = false,
  ) {
    super(message);
    this.name = "DiarizeError";
  }
}

export const QUOTA_CODE = "quota";

/** Whether an OpenAI refusal means the account has no credit or budget left. */
export function isQuotaRefusal(status: number, body: string): boolean {
  if (status === 402) return true;
  if (status !== 429 && status !== 400 && status !== 403) return false;
  if (/insufficient_quota|credit_balance_exhausted|no credits? remaining|billing_hard_limit|billing_not_active|spend_limit|usage_limit_exceeded/i.test(body)) {
    return true;
  }
  return status === 429 && /billing/i.test(body) && !/rate.?limit/i.test(body);
}

export function quotaError(): DiarizeError {
  return new DiarizeError(
    "Crédits OpenAI épuisés : l’import est arrêté. Ajoutez des crédits dans la facturation du compte OpenAI, puis réimportez le fichier.",
    500,
    false,
    QUOTA_CODE,
  );
}

export function isQuotaError(err: unknown): err is DiarizeError {
  return err instanceof DiarizeError && err.code === QUOTA_CODE;
}

/** The shared budget for temporary audio is used up. */
export const STAGING_FULL_CODE = "staging_full";
/** The database itself refused to grow. */
export const DATABASE_FULL_CODE = "database_full";

export function databaseFullError(): DiarizeError {
  return new DiarizeError(
    "La base de données du serveur est pleine. Le traitement est arrêté et son audio temporaire a été effacé. Réessayez plus tard ou supprimez d’anciennes diarisations de l’historique.",
    507,
    false,
    DATABASE_FULL_CODE,
  );
}

export function isDatabaseFull(err: unknown): err is DiarizeError {
  return err instanceof DiarizeError && err.code === DATABASE_FULL_CODE;
}

export function isStorageFull(err: unknown): err is DiarizeError {
  return err instanceof DiarizeError && (err.code === DATABASE_FULL_CODE || err.code === STAGING_FULL_CODE);
}
