import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { DiarizeError } from "../../../lib/diarize-error";
import { deleteHistory, listHistory, readHistoryChunk, writeHistoryChunk } from "../../../lib/history-store";
import { HISTORY_WRITE_BYTES } from "../../../lib/history-types";
import { rateLimit } from "../../../lib/openai";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_STORE = { "cache-control": "private, no-store" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function jsonError(error: string, status: number, extra: Record<string, unknown> = {}) {
  return json({ error, ...extra }, status);
}

async function viewer(request: Request): Promise<string | Response> {
  const identity = await requireIdentity(request);
  if (!(identity instanceof Response)) {
    if (!rateLimit(`history:${identity.sub}`, 600)) {
      return jsonError("Trop de requêtes d’historique. Nouvel essai dans un instant.", 429, { retryable: true });
    }
    return identity.sub;
  }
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
    return jsonError("Vérification de session momentanément indisponible.", 503, { retryable: true });
  }
  return json(payload, identity.status || 401);
}

function failure(err: unknown) {
  if (err instanceof DiarizeError) {
    return jsonError(err.message, err.status, {
      retryable: err.retryable,
      ...(err.code ? { code: err.code } : {}),
    });
  }
  console.error("history failed", err instanceof Error ? err.message : "unknown");
  return jsonError("Historique momentanément indisponible.", 503, { retryable: true });
}

function int(raw: string | null, fallback = NaN): number {
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) ? n : NaN;
}

/** GET ?offset=n lists the viewer's entries; GET ?id=…&index=n reads one slice of an entry. */
export async function GET(request: Request) {
  try {
    const sub = await viewer(request);
    if (sub instanceof Response) return sub;
    const q = new URL(request.url).searchParams;
    const id = q.get("id");
    if (id !== null) {
      const index = int(q.get("index"), 0);
      if (!(index >= 0 && index < 10_000)) return jsonError("Index de morceau hors limites.", 400);
      return json({ ok: true, ...(await readHistoryChunk(sub, id, index)) });
    }
    const offset = int(q.get("offset"), 0);
    if (!(offset >= 0 && offset < 1_000_000)) return jsonError("Page d’historique invalide.", 400);
    return json({ ok: true, ...(await listHistory(sub, offset)) });
  } catch (err) {
    return failure(err);
  }
}

/** POST action=save stores one slice of an entry; action=delete removes an entry. */
export async function POST(request: Request) {
  try {
    const sub = await viewer(request);
    if (sub instanceof Response) return sub;
    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > HISTORY_WRITE_BYTES + 32 * 1024) {
      return jsonError("Morceau d’historique trop volumineux.", 413);
    }
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return jsonError("Formulaire d’historique invalide.", 400);
    }
    const str = (key: string) => {
      const v = form.get(key);
      return typeof v === "string" ? v.trim() : "";
    };
    const action = str("action");
    const id = str("id");
    if (action === "delete") {
      await deleteHistory(sub, id);
      return json({ ok: true });
    }
    if (action !== "save") return jsonError("Action d’historique inconnue.", 400);
    const chunk = form.get("chunk");
    if (!(chunk instanceof Blob)) return jsonError("Morceau d’historique manquant.", 400);
    if (chunk.size > HISTORY_WRITE_BYTES) return jsonError("Morceau d’historique trop volumineux.", 413);
    const entry = await writeHistoryChunk({
      sub,
      id,
      transferId: str("transferId"),
      index: int(str("index")),
      total: int(str("total")),
      bytes: new Uint8Array(await chunk.arrayBuffer()),
      create: str("mode") === "create",
    });
    return json({ ok: true, entry });
  } catch (err) {
    return failure(err);
  }
}
