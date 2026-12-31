import { NextResponse } from "next/server";
import { DiarizeError } from "../../../../lib/diarize-error";
import { plaudAccount } from "../../../../lib/plaud-mcp";
import { abandonPlaudLogin, finishPlaudLogin, pendingPlaudReturnPath, requestOrigin } from "../../../../lib/plaud-oauth";
import { plaudViewer } from "../../../../lib/plaud-viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const viewer = await plaudViewer(request);
  const url = new URL(request.url);
  const origin = requestOrigin(request);
  if (viewer instanceof Response) return viewer;
  const back = (path: string, flag: string, detail?: string) => {
    const next = new URL(path, origin);
    next.searchParams.set("plaud", flag);
    if (detail) next.searchParams.set("detail", detail.slice(0, 180));
    return NextResponse.redirect(next, 302);
  };
  const denied = url.searchParams.get("error");
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  if (denied) return back(await abandonPlaudLogin(state), "refuse");
  if (!code || !state) return back(await abandonPlaudLogin(state), "erreur", "Réponse Plaud incomplète.");
  const returnPath = (await pendingPlaudReturnPath(state)) ?? "/mobile";
  try {
    const path = await finishPlaudLogin(viewer.sub, code, state);
    try {
      await plaudAccount(viewer.sub);
    } catch {
      /* the link is stored even if the account name is unavailable */
    }
    return back(path, "ok");
  } catch (err) {
    const message = err instanceof DiarizeError ? err.message : "Connexion Plaud impossible.";
    return back(returnPath, "erreur", message);
  }
}
