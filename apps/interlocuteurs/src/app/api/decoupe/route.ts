import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { GATEWAY_MAX_BYTES } from "../../../lib/audio-limits";
import { CUT_READ_BYTES, encodeFrame, type CutTarget } from "../../../lib/cut-plan";
import { analyzeCutSource, closeCutSession, cutPiece, freeCutAfterFull, previewClip, readCut, readPeaks, stageCutSlice, touchCutSession } from "../../../lib/cut-store";
import { DiarizeError } from "../../../lib/diarize-error";
import { rateLimit } from "../../../lib/openai";
import { beforeDeadline, startBudget, type RequestBudget } from "../../../lib/request-budget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_STORE = { "cache-control": "private, no-store" };
const TARGETS: CutTarget[] = ["original", "mp3", "wav", "import"];

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function jsonError(error: string, status: number, extra: Record<string, unknown> = {}) {
  return json({ error, ...extra }, status);
}

function frame(head: unknown, body: Uint8Array) {
  return new Response(encodeFrame(head, body) as BodyInit, {
    headers: { ...NO_STORE, "content-type": "application/octet-stream", "x-content-type-options": "nosniff" },
  });
}

function failure(err: unknown) {
  if (err instanceof DiarizeError) {
    return jsonError(err.message, err.status, { retryable: err.retryable, ...(err.code ? { code: err.code } : {}) });
  }
  console.error("decoupe failed", err instanceof Error ? err.message : "unknown");
  return jsonError("Découpe momentanément indisponible. Nouvel essai dans un instant.", 503, { retryable: true });
}

/**
 * stage: one upload slice. analyze: one bounded waveform step. peaks: waveform bytes.
 * cut: one bounded cutting step. read: bytes of the cut piece. preview: a listening clip.
 * ping: keep the session alive. done: free it.
 */
export async function POST(request: Request) {
  const budget = startBudget();
  return beforeDeadline<Response>(handle(request, budget), budget.end, () =>
    jsonError("Serveur trop lent pour cette requête. Nouvel essai dans un instant.", 503, { retryable: true, code: "slow" }),
  );
}

async function handle(request: Request, budget: RequestBudget): Promise<Response> {
  try {
    const identity = await requireIdentity(request);
    if (identity instanceof Response) {
      let payload: { error?: string; reason?: string } = { error: identity.status === 403 ? "forbidden" : "unauthorized" };
      try {
        payload = { ...payload, ...(JSON.parse(await identity.text()) as object) };
      } catch {
        /* keep defaults */
      }
      if (payload.reason === "issuer_unreachable") {
        return jsonError("Vérification de session momentanément indisponible.", 503, { retryable: true });
      }
      return json(payload, identity.status || 401);
    }
    const sub = identity.sub;
    if (Number(request.headers.get("content-length") || 0) > GATEWAY_MAX_BYTES + 64 * 1024) {
      return jsonError("Partie trop volumineuse pour la passerelle (max 512 Ko).", 413);
    }
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return jsonError("Formulaire audio invalide.", 400);
    }
    const str = (key: string) => {
      const v = form.get(key);
      return typeof v === "string" ? v.trim() : "";
    };
    const int = (key: string, fallback = NaN) => {
      const raw = str(key);
      if (!raw) return fallback;
      const n = Number(raw);
      return Number.isSafeInteger(n) ? n : NaN;
    };
    const phase = str("phase");
    const id = str("uploadId");
    const heavy = phase === "cut" || phase === "preview" || phase === "analyze";
    if (!rateLimit(`cut-${heavy ? "work" : "io"}:${sub}`, heavy ? 400 : 3000)) {
      return jsonError("Trop de requêtes d’un coup. Nouvel essai dans un instant.", 429, { retryable: true });
    }

    try {
      return await act(phase, sub, id, form, str, int, budget);
    } catch (err) {
      await freeCutAfterFull(sub, id, err, phase === "cut");
      throw err;
    }
  } catch (err) {
    return failure(err);
  }
}

async function act(
  phase: string,
  sub: string,
  id: string,
  form: FormData,
  str: (key: string) => string,
  int: (key: string, fallback?: number) => number,
  budget: RequestBudget,
): Promise<Response> {
  switch (phase) {
    case "stage": {
      const audio = form.get("audio");
      if (!(audio instanceof Blob) || !audio.size) return jsonError("Morceau audio manquant.", 400);
      if (audio.size > GATEWAY_MAX_BYTES) return jsonError("Partie trop volumineuse pour la passerelle.", 413);
      await stageCutSlice(sub, id, int("chunkIndex"), int("chunkTotal"), new Uint8Array(await audio.arrayBuffer()), str("name"));
      return json({ ok: true });
    }
    case "analyze":
      try {
        return json({ ok: true, ...(await analyzeCutSource(sub, id, int("step", 0), budget, str("force") === "1")) });
      } catch (err) {
        if (err instanceof DiarizeError && err.status === 422) await closeCutSession(sub, id).catch(() => undefined);
        throw err;
      }
    case "peaks":
      return frame({ ok: true }, await readPeaks(sub, id, int("offset", 0), int("len", CUT_READ_BYTES)));
    case "cut": {
      const target = str("format") as CutTarget;
      if (!TARGETS.includes(target)) return jsonError("Format d’export inconnu.", 400);
      const { progress, body } = await cutPiece(
        sub,
        id,
        {
          cutId: str("cutId"),
          startMs: int("startMs"),
          endMs: int("endMs"),
          target,
          step: int("step", 0),
          careful: str("careful") === "1",
          force: str("force") === "1",
          spanMs: int("spanMs", 0) || 0,
          maxBytes: int("maxBytes", 0) || 0,
          len: int("len", CUT_READ_BYTES),
          stream: str("stream") === "1",
          have: int("have", 0) || 0,
        },
        budget,
      );
      return frame(progress, body);
    }
    case "read":
      return frame({ ok: true }, await readCut(sub, id, str("cutId"), int("offset"), int("len", CUT_READ_BYTES)));
    case "preview":
      return frame({ ok: true }, await previewClip(sub, id, int("startMs"), budget));
    case "ping":
      return json({ ok: true, alive: await touchCutSession(sub, id) });
    case "done":
      await closeCutSession(sub, id);
      return json({ ok: true });
    default:
      return jsonError("Action de découpe inconnue.", 400);
  }
}
