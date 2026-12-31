import { NextResponse } from "next/server";
import { beginPlaudLogin, requestOrigin, safeReturnPath } from "../../../../lib/plaud-oauth";
import { plaudViewer } from "../../../../lib/plaud-viewer";
import { DiarizeError } from "../../../../lib/diarize-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const viewer = await plaudViewer(request);
  if (viewer instanceof Response) return viewer;
  const url = new URL(request.url);
  const origin = requestOrigin(request);
  try {
    const next = await beginPlaudLogin(viewer.sub, origin, safeReturnPath(url.searchParams.get("return")));
    return NextResponse.redirect(next, 302);
  } catch (err) {
    const message = err instanceof DiarizeError ? err.message : "Connexion Plaud impossible.";
    const back = new URL(safeReturnPath(url.searchParams.get("return")), origin);
    back.searchParams.set("plaud", "erreur");
    back.searchParams.set("detail", message);
    return NextResponse.redirect(back, 302);
  }
}
