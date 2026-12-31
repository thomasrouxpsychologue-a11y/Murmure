import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../../cursor/identity";
import {
  CONTEXT_CHARS,
  STEP_MAX_NOTES,
  STEP_MAX_PART,
  STEP_MAX_WORDS,
  writeGroups,
  type StepRequest,
} from "../../../../lib/long-report";
import { stepPrompt } from "../../../../lib/long-report-prompts";
import { chatStep, ChatStepError, hasOpenAiKey, rateLimit } from "../../../../lib/openai";
import { cleanSessionDate, isReportKind } from "../../../../lib/report-templates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Answer before the host's 24 s limit. */
const DEADLINE_MS = 20_000;
const MAX_BODY_BYTES = 400 * 1024;

const reply = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: { "cache-control": "private, no-store" } });

const whole = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

function parse(raw: unknown): StepRequest | null {
  const b = (raw ?? {}) as Record<string, unknown>;
  const { step, kind, text, words } = b;
  if (step !== "notes" && step !== "condense" && step !== "write") return null;
  if (!isReportKind(kind) || typeof text !== "string" || !text.trim()) return null;
  if (text.length > (step === "notes" ? STEP_MAX_PART : STEP_MAX_NOTES)) return null;
  if (!whole(words, 20, STEP_MAX_WORDS)) return null;
  const req: StepRequest = {
    step,
    kind,
    text,
    words,
    title: typeof b.title === "string" ? b.title.trim().slice(0, 300) : "",
    sessionDate: cleanSessionDate(b.sessionDate),
  };
  if (step === "write") {
    if (!whole(b.parts, 2, 1_000) || !whole(b.group, 0, writeGroups(kind, b.parts).length - 1)) return null;
    return { ...req, parts: b.parts, group: b.group };
  }
  if (!whole(b.count, 1, 1_000) || !whole(b.index, 0, b.count - 1)) return null;
  const context = typeof b.context === "string" ? b.context.slice(-CONTEXT_CHARS).trim() : "";
  return { ...req, index: b.index, count: b.count, context: context || undefined };
}

/** One step of a report on a long transcript. */
export async function POST(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;

  // An 8 h transcript takes about 50 steps.
  if (!rateLimit(`report-step:${identity.sub}`, 240)) {
    return reply({ error: "Trop de requêtes. Réessayez dans une minute." }, 429);
  }
  if (Number(request.headers.get("content-length") || "0") > MAX_BODY_BYTES) {
    return reply({ error: "Étape trop volumineuse (413)." }, 413);
  }

  let req: StepRequest | null;
  try {
    req = parse(await request.json());
  } catch {
    req = null;
  }
  if (!req) return reply({ error: "Étape de rédaction invalide." }, 400);

  if (!hasOpenAiKey()) return reply({ demoMode: true });

  try {
    return reply(await chatStep({ ...stepPrompt(req), deadlineMs: DEADLINE_MS }));
  } catch (err) {
    console.error("report step failed", err instanceof Error ? err.message : "unknown");
    const status = err instanceof ChatStepError ? err.status : 502;
    if (status === 504) return reply({ error: "Le service de rédaction met trop de temps à répondre." }, 504);
    if (status === 429) return reply({ error: "Le service de rédaction est saturé. Réessayez dans une minute." }, 429);
    if (status === 401 || status === 403) return reply({ error: "Le service de rédaction refuse l’accès (clé OpenAI)." }, 424);
    if (status === 400) return reply({ error: "Le service de rédaction a refusé ce texte." }, 422);
    return reply({ error: "Le service de rédaction est indisponible pour le moment." }, 502);
  }
}
