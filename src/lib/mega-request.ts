import type { MegaCredsInput } from "./mega";
import { megaCredsFromRequest, resolveMegaCreds } from "./mega";

/** Creds from device headers, else Cursor Secrets env. */
export function credsForMegaRequest(request: Request): MegaCredsInput | null {
  return resolveMegaCreds(megaCredsFromRequest(request));
}
