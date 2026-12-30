import { createHash } from "node:crypto";

/**
 * Lets Murmure and Interlocuteurs check that the same person is signed in to
 * both, without sending the identity itself. Murmure computes the same value.
 */
export function viewerTag(nonce: string, sub: string): string {
  return createHash("sha256").update(`interlocuteurs-murmure-v1|${nonce}|${sub}`).digest("hex").slice(0, 32);
}
