import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { DiarizeError } from "../../../lib/diarize-error";
import { listMarkdownFiles, readMarkdownChunk } from "../../../lib/history-store";
import { isBridgeNonce, isViewerTag } from "../../../lib/murmure-bridge";
import { rateLimit } from "../../../lib/openai";
import { viewerTag } from "../../../lib/viewer-tag";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NO_STORE = { "cache-control": "private, no-store" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function jsonError(error: string, status: number, extra: Record<string, unknown> = {}) {
  return json({ error, ...extra }, status);
}

function int(raw: string | null, max: number): number | null {
  const n = raw === null || raw === "" ? 0 : Number(raw);
  return Number.isInteger(n) && n >= 0 && n < max ? n : null;
}

/**
 * Read-only access to the viewer's Markdown files, for this app's own pages.
 * ?offset=n lists them; ?id=…&index=n reads one slice of a file.
 * ?n=…&v=… also checks that the viewer is the one signed in to Murmure.
 */
export async function GET(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") {
    return jsonError("Accès refusé.", 403);
  }
  const identity = await requireIdentity(request);
  if (identity instanceof Response) {
    const body = (await identity.json().catch(() => ({}))) as { reason?: string };
    if (body.reason === "issuer_unreachable") {
      return jsonError("Vérification de session momentanément indisponible.", 503, { retryable: true });
    }
    return json({ error: "unauthorized", ...body }, 401);
  }
  if (!rateLimit(`markdown:${identity.sub}`, 600)) {
    return jsonError("Trop de requêtes. Nouvel essai dans un instant.", 429, { retryable: true });
  }

  const q = new URL(request.url).searchParams;
  let viewer: string | undefined;
  if (q.has("n") || q.has("v")) {
    const nonce = q.get("n") ?? "";
    const expected = q.get("v") ?? "";
    if (!isBridgeNonce(nonce) || !isViewerTag(expected)) return jsonError("Demande de Murmure invalide.", 400);
    viewer = viewerTag(nonce, identity.sub);
    if (identity.kind !== "person" || viewer !== expected) {
      // Not 403: the browser client reads that as an expired session.
      return jsonError("Le compte connecté à Interlocuteurs n’est pas celui de Murmure.", 409, { code: "other_viewer" });
    }
  }

  try {
    const id = q.get("id");
    if (id !== null) {
      const index = int(q.get("index"), 10_000);
      if (index === null) return jsonError("Index de morceau hors limites.", 400);
      return json({ ok: true, viewer, ...(await readMarkdownChunk(identity.sub, id, index)) });
    }
    const offset = int(q.get("offset"), 1_000_000);
    if (offset === null) return jsonError("Page invalide.", 400);
    return json({ ok: true, viewer, ...(await listMarkdownFiles(identity.sub, offset)) });
  } catch (err) {
    if (err instanceof DiarizeError) {
      return jsonError(err.message, err.status, { retryable: err.retryable, ...(err.code ? { code: err.code } : {}) });
    }
    console.error("markdown failed", err instanceof Error ? err.message : "unknown");
    return jsonError("Fichiers Markdown momentanément indisponibles.", 503, { retryable: true });
  }
}
