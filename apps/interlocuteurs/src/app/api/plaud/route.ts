import { NextResponse } from "next/server";
import { DiarizeError } from "../../../lib/diarize-error";
import { listPlaudRecordings, plaudAccount } from "../../../lib/plaud-mcp";
import { disconnectPlaud, readPlaudLink } from "../../../lib/plaud-oauth";
import { continuePlaudPull, feedPlaudPull, startPlaudPull } from "../../../lib/plaud-pull";
import { plaudViewer } from "../../../lib/plaud-viewer";
import { rateLimit } from "../../../lib/openai";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NO_STORE = { "cache-control": "private, no-store" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function fail(err: unknown) {
  if (err instanceof DiarizeError) {
    return json({ error: err.message, retryable: err.retryable, ...(err.code ? { code: err.code } : {}) }, err.status);
  }
  const detail = err instanceof Error ? err.message : "erreur";
  console.error("plaud", detail.replace(/https:\/\/\S+/g, "https://…"));
  return json({ error: "Plaud est momentanément indisponible.", retryable: true }, 502);
}

export async function GET(request: Request) {
  const viewer = await plaudViewer(request);
  if (viewer instanceof Response) return viewer;
  if (!rateLimit(`plaud-read:${viewer.sub}`, 120)) return json({ error: "Trop de demandes Plaud. Réessayez dans un instant.", retryable: true }, 429);
  try {
    const link = await readPlaudLink(viewer.sub);
    if (!link) return json({ connected: false });
    const action = new URL(request.url).searchParams.get("action") || "status";
    if (action === "files") {
      const files = await listPlaudRecordings(viewer.sub);
      return json({ connected: true, account: link.accountLabel, files });
    }
    let account = link.accountLabel;
    if (!account) {
      try {
        account = await plaudAccount(viewer.sub);
      } catch {
        account = null;
      }
    }
    return json({ connected: true, account });
  } catch (err) {
    return fail(err);
  }
}

export async function POST(request: Request) {
  const viewer = await plaudViewer(request);
  if (viewer instanceof Response) return viewer;
  let body: { action?: string; fileId?: string; uploadId?: string; from?: number; count?: number };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: "Demande Plaud invalide." }, 400);
  }
  try {
    if (body.action === "disconnect") {
      await disconnectPlaud(viewer.sub);
      return json({ connected: false });
    }
    if (!rateLimit(`plaud-pull:${viewer.sub}`, 400)) {
      return json({ error: "Trop de téléchargements Plaud. Réessayez dans un instant.", retryable: true }, 429);
    }
    if (body.action === "pull") {
      if (!body.fileId) return json({ error: "Choisissez un enregistrement Plaud." }, 400);
      return json(await startPlaudPull(viewer.sub, body.fileId));
    }
    if (body.action === "continue") {
      if (!body.uploadId) return json({ error: "Téléchargement Plaud manquant." }, 400);
      return json(await continuePlaudPull(viewer.sub, body.uploadId));
    }
    if (body.action === "feed") {
      if (!body.uploadId) return json({ error: "Téléchargement Plaud manquant." }, 400);
      return json(await feedPlaudPull(viewer.sub, body.uploadId, Number(body.from), Number(body.count) || 1));
    }
    return json({ error: "Action Plaud inconnue." }, 400);
  } catch (err) {
    return fail(err);
  }
}
