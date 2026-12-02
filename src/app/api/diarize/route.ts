import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import {
  normalizeDiarizationMarkdown,
  plainTranscriptToMarkdown,
} from "../../../lib/diarize-md";
import {
  chatDiarizeMarkdown,
  hasOpenAiKey,
  rateLimit,
} from "../../../lib/openai";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;

  if (!rateLimit(`diarize:${identity.sub}`, 20)) {
    return NextResponse.json(
      { error: "Trop de requêtes. Réessayez dans une minute." },
      { status: 429 },
    );
  }

  let body: { transcript?: string; title?: string; createdAt?: string };
  try {
    body = (await request.json()) as {
      transcript?: string;
      title?: string;
      createdAt?: string;
    };
  } catch {
    return NextResponse.json({ error: "JSON invalide." }, { status: 400 });
  }

  const transcript = (body.transcript ?? "").trim();
  const title = (body.title ?? "Note").trim() || "Note";
  const createdAt = body.createdAt;

  if (transcript.length < 20) {
    return NextResponse.json(
      { error: "Texte trop court pour une diarisation." },
      { status: 400 },
    );
  }

  if (!hasOpenAiKey()) {
    const markdown = plainTranscriptToMarkdown({
      title,
      createdAt,
      transcript,
    });
    return NextResponse.json(
      {
        markdown,
        demoMode: true,
        message:
          "Mode démo : diarisation simple (sans détection de locuteurs). Ajoutez OPENAI_API_KEY pour les locuteurs.",
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  }

  try {
    const raw = await chatDiarizeMarkdown(transcript, title);
    const markdown = normalizeDiarizationMarkdown(raw, title, createdAt);
    return NextResponse.json(
      { markdown, demoMode: false },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (err) {
    console.error("diarize failed", err instanceof Error ? err.message : "unknown");
    // Fallback: still return usable Markdown so export never hard-fails.
    const markdown = plainTranscriptToMarkdown({
      title,
      createdAt,
      transcript,
    });
    return NextResponse.json(
      {
        markdown,
        demoMode: false,
        fallback: true,
        message:
          "Diarisation locuteurs indisponible — export Markdown de la transcription seule.",
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  }
}
