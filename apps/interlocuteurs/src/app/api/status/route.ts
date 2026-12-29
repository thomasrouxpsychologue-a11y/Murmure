import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { MISSING_DB_MESSAGE, probeStageDb, stageDbBackend } from "../../../lib/db";
import { hasFfmpeg } from "../../../lib/ffmpeg-normalize";
import { hasOpenAiKey } from "../../../lib/openai";
import {
  hasPrecisionBackend,
  precisionAuthHeaders,
  precisionBackendUrl,
  precisionTokenConfigured,
  precisionUrlConfigured,
} from "../../../lib/precision-client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BUILD_ID = "interlocuteurs-phone-audit-2026-12-30a";

async function probePrecision(): Promise<boolean> {
  if (!hasPrecisionBackend()) return false;
  const base = precisionBackendUrl();
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1500);
    try {
      const res = await fetch(`${base}/health`, {
        headers: precisionAuthHeaders(),
        signal: ac.signal,
        cache: "no-store",
      });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

function precisionSetupHint(
  configured: boolean,
  ready: boolean,
): string | null {
  if (ready) return null;
  if (!configured) {
    return (
      "Précision (desktop) : liez DIARIZE_PRECISION_URL et DIARIZE_PRECISION_TOKEN " +
      "dans les secrets Cursor quand le sidecar GPU sera prêt. " +
      "HF_TOKEN + ffmpeg restent sur la machine sidecar. " +
      "En attendant, OpenAI reste le secours."
    );
  }
  return (
    "Sidecar précision configuré mais non joignable : démarrez le service GPU " +
    "(HF_TOKEN, DIARIZE_PRECISION_TOKEN, ffmpeg) et vérifiez URL + token " +
    "(tunnel / HTTPS public). OpenAI reste utilisable."
  );
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);
}

export async function GET(request: Request) {
  try {
    return await status(request);
  } catch (err) {
    console.error("status failed", err instanceof Error ? err.message : err);
    return NextResponse.json(
      { error: "Statut indisponible.", retryable: true },
      { status: 503, headers: { "cache-control": "private, no-store" } },
    );
  }
}

async function status(request: Request) {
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
      headers: {
        "cache-control": "private, no-store",
        "content-type": "application/json",
      },
    });
  }

  const openaiReady = hasOpenAiKey();
  const [ffmpegReady, stageDb, precisionReady] = await Promise.all([
    withTimeout(hasFfmpeg(), 8_000, false),
    withTimeout(probeStageDb(), 10_000, { ready: false, backend: stageDbBackend(), detail: "délai dépassé" }),
    probePrecision(),
  ]);
  const precisionUrlSet = precisionUrlConfigured();
  const precisionTokenSet = precisionTokenConfigured();
  const precisionConfigured = hasPrecisionBackend();
  // Phone uses setupHint only — never put DIARIZE_PRECISION / GPU noise here.
  const setupHint = !openaiReady
    ? "OPENAI_API_KEY manquante — ajoutez-la dans les secrets Cursor."
    : stageDb.backend === "none"
      ? MISSING_DB_MESSAGE
      : !stageDb.ready
        ? "Stockage temporaire audio momentanément indisponible. Réessayez dans un instant."
        : null;
  const precisionHint = precisionSetupHint(precisionConfigured, precisionReady);
  return NextResponse.json(
    {
      diarizeReady: precisionReady || openaiReady,
      whisperReady: openaiReady,
      openaiReady,
      ffmpegReady,
      stageDbReady: stageDb.ready,
      stageDbBackend: stageDb.backend,
      stageDbDetail: stageDb.detail ?? null,
      precisionUrlSet,
      precisionTokenSet,
      precisionConfigured,
      precisionReady,
      setupHint,
      precisionSetupHint: precisionHint,
      primaryEngine: precisionReady
        ? "pyannote-whisperx"
        : openaiReady
          ? "openai"
          : "none",
      buildId: BUILD_ID,
      product: "diarize-only",
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
