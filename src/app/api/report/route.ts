import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../cursor/identity";
import {
  cleanSessionDate,
  emptyReportMarkdown,
  ensureReportSections,
  getReportTemplate,
  isReportKind,
  withSessionDate,
  type ReportKind,
} from "../../../lib/report-templates";
import { DIRECT_MAX_CHARS, REPORT_MAX_CHARS, REPORT_TOO_LONG } from "../../../lib/long-report";
import { withFullDiarization } from "../../../lib/report-full";
import {
  chatReportMarkdown,
  hasOpenAiKey,
  rateLimit,
} from "../../../lib/openai";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;

  if (!rateLimit(`report:${identity.sub}`, 20)) {
    return NextResponse.json(
      { error: "Trop de requêtes. Réessayez dans une minute." },
      { status: 429 },
    );
  }

  const contentLength = Number(request.headers.get("content-length") || "0");
  // Soft guard vs hosting gateway 413 (Payload Too Large) on oversized JSON.
  if (contentLength > 3_500_000) {
    return NextResponse.json(
      {
        error:
          "Texte trop volumineux (413). Raccourcissez la diarisation avant rédaction.",
      },
      { status: 413 },
    );
  }

  let body: {
    transcript?: string;
    title?: string;
    createdAt?: string;
    sessionDate?: string;
    kind?: string;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "JSON invalide." }, { status: 400 });
  }

  const transcript = (body.transcript ?? "").trim();
  const title = (body.title ?? "Note").trim() || "Note";
  const createdAt = body.createdAt;
  const sessionDate = cleanSessionDate(body.sessionDate);
  const kind: ReportKind = isReportKind(body.kind) ? body.kind : "seance";
  const tpl = getReportTemplate(kind);

  if (transcript.length < 20) {
    return NextResponse.json(
      { error: "Texte trop court pour un compte rendu." },
      { status: 400 },
    );
  }

  if (transcript.length > REPORT_MAX_CHARS) {
    return NextResponse.json({ error: REPORT_TOO_LONG }, { status: 413 });
  }

  if (!hasOpenAiKey()) {
    const markdown = withFullDiarization(
      emptyReportMarkdown({
        kind,
        title,
        createdAt,
        sessionDate,
        transcriptHint: transcript,
      }),
      transcript,
      kind,
    );
    return NextResponse.json(
      {
        markdown,
        kind,
        demoMode: true,
        message:
          "Mode démo : squelette Markdown sans IA. Ajoutez OPENAI_API_KEY pour remplir les parties.",
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  }

  // Longer texts are written in steps by the browser; only an outdated page sends them here.
  if (transcript.length > DIRECT_MAX_CHARS[kind]) {
    return NextResponse.json(
      { error: "Ce texte long se rédige en plusieurs étapes. Rechargez la page, puis relancez la rédaction." },
      { status: 413 },
    );
  }

  try {
    const raw = await chatReportMarkdown({
      transcript,
      title,
      kind,
      sections: tpl.sections,
      label: tpl.label,
      writingHints: tpl.writingHints,
      sessionDate,
    });
    const markdown = withFullDiarization(
      withSessionDate(ensureReportSections(raw, kind), kind, sessionDate),
      transcript,
      kind,
    );
    return NextResponse.json(
      { markdown, kind, demoMode: false },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (err) {
    console.error("report failed", err instanceof Error ? err.message : "unknown");
    const markdown = withFullDiarization(
      emptyReportMarkdown({
        kind,
        title,
        createdAt,
        sessionDate,
        transcriptHint: transcript,
      }),
      transcript,
      kind,
    );
    return NextResponse.json(
      {
        markdown,
        kind,
        demoMode: false,
        fallback: true,
        message:
          "Génération IA indisponible — squelette Markdown exportable téléchargé.",
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  }
}
