import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import { chatSummary, hasOpenAiKey, rateLimit } from "../../../lib/openai";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;

  if (!rateLimit(`summarize:${identity.sub}`, 30)) {
    return NextResponse.json(
      { error: "Trop de requêtes. Réessayez dans une minute." },
      { status: 429 },
    );
  }

  let body: { transcript?: string };
  try {
    body = (await request.json()) as { transcript?: string };
  } catch {
    return NextResponse.json({ error: "JSON invalide." }, { status: 400 });
  }

  const transcript = (body.transcript ?? "").trim();
  if (transcript.length < 40) {
    return NextResponse.json(
      { summary: "", demoMode: !hasOpenAiKey(), message: "Texte trop court pour un résumé." },
      { headers: { "cache-control": "private, no-store" } },
    );
  }

  // One request reads the whole text; longer ones go through the stepped report.
  if (transcript.length > 100_000) {
    return NextResponse.json(
      { error: "Texte trop long pour un résumé en une fois (100 000 caractères au plus)." },
      { status: 413 },
    );
  }

  if (!hasOpenAiKey()) {
    return NextResponse.json(
      {
        summary: "",
        demoMode: true,
        message: "Résumé indisponible sans OPENAI_API_KEY.",
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  }

  try {
    const summary = await chatSummary(transcript);
    return NextResponse.json(
      { summary, demoMode: false },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (err) {
    console.error("summarize failed", err instanceof Error ? err.message : "unknown");
    return NextResponse.json(
      { error: "Échec du résumé." },
      { status: 502 },
    );
  }
}
