import { NextResponse } from "next/server";
import { requireIdentity } from "../../cursor/identity";

export async function plaudViewer(request: Request): Promise<{ sub: string } | Response> {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) {
    const body = await identity.text();
    let payload: { error?: string; reason?: string } = {
      error: identity.status === 403 ? "forbidden" : "unauthorized",
    };
    try {
      payload = { ...payload, ...(JSON.parse(body) as object) };
    } catch {
      /* keep defaults */
    }
    if (payload.reason === "issuer_unreachable") {
      return NextResponse.json(
        { error: "Vérification de session momentanément indisponible.", retryable: true },
        { status: 503, headers: { "cache-control": "private, no-store" } },
      );
    }
    return NextResponse.json(payload, {
      status: identity.status || 401,
      headers: { "cache-control": "private, no-store", "content-type": "application/json" },
    });
  }
  return { sub: identity.sub };
}
