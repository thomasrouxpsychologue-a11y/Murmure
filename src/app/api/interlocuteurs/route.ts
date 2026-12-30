import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { isBridgeNonce } from "../../../lib/murmure-bridge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "private, no-store" };

/**
 * GET ?n=<nonce> gives a one-time tag of the signed-in viewer. Interlocuteurs
 * computes the same tag (viewer-tag.ts) and answers only for that viewer.
 */
export async function GET(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) {
    return NextResponse.json(
      { error: "Session Cursor expirée — rouvrez l’app depuis Cursor puis réessayez." },
      { status: 401, headers: NO_STORE },
    );
  }
  if (identity.kind !== "person") {
    return NextResponse.json({ error: "Réservé à une personne connectée." }, { status: 403, headers: NO_STORE });
  }
  const nonce = new URL(request.url).searchParams.get("n") ?? "";
  if (!isBridgeNonce(nonce)) {
    return NextResponse.json({ error: "Demande invalide." }, { status: 400, headers: NO_STORE });
  }
  const viewer = createHash("sha256").update(`interlocuteurs-murmure-v1|${nonce}|${identity.sub}`).digest("hex").slice(0, 32);
  return NextResponse.json({ viewer }, { headers: NO_STORE });
}
