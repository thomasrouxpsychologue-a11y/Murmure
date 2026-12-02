import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../../cursor/identity";
import { hasMegaCredentials } from "../../../../lib/mega";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;

  return NextResponse.json(
    { megaReady: hasMegaCredentials() },
    { headers: { "cache-control": "private, no-store" } },
  );
}
