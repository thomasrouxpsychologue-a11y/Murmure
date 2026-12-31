/** Browser side of the stepped report. See long-report.ts. */

import { readJsonResponse } from "./http-json";
import { StepError, writeLongReport, type LongProgress, type StepAnswer, type StepRequest } from "./long-report";
import { withFullDiarization } from "./report-full";
import { cleanSessionDate, emptyReportMarkdown, ensureReportSections, getReportTemplate, withSessionDate, type ReportKind } from "./report-templates";
import { isDocumentHidden, waitUntilVisible } from "./transient-network";
import type { ReportResponse } from "./types";

const TIMEOUT_MS = 30_000;

/** Steps of the last unfinished run, so trying again does not pay for them twice. */
let unfinished: { key: string; done: Map<string, string> } | null = null;

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(() => void waitUntilVisible().then(end), ms);
    signal?.addEventListener("abort", end);
  });
}

async function send(req: StepRequest, signal?: AbortSignal): Promise<StepAnswer> {
  const stop = new AbortController();
  const abort = () => stop.abort();
  signal?.addEventListener("abort", abort);
  const timer = setTimeout(abort, TIMEOUT_MS);
  try {
    const res = await fetch("/api/report/step", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
      cache: "no-store",
      signal: stop.signal,
    });
    const { status } = res;
    const retry = status === 408 || status === 429 || status >= 500;
    const opts = { retry, slow: status === 504, waitMs: status === 429 ? 10_000 : 0 };
    let data: StepAnswer & { error?: string };
    try {
      data = await readJsonResponse(res, "Rédaction impossible");
    } catch (err) {
      if (stop.signal.aborted || err instanceof TypeError) throw err;
      throw new StepError(err instanceof Error ? err.message : "Rédaction impossible.", { ...opts, retry: retry || res.ok });
    }
    if (!res.ok) throw new StepError(data.error || `Rédaction impossible (${status}).`, opts);
    return data;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/** Same answer as /api/report, for a transcript too long for one request. */
export async function requestLongReport(opts: {
  transcript: string;
  title: string;
  createdAt: string;
  sessionDate: string;
  kind: ReportKind;
  onProgress: (p: LongProgress) => void;
  signal?: AbortSignal;
}): Promise<ReportResponse> {
  const { transcript, title, createdAt, kind } = opts;
  const sessionDate = cleanSessionDate(opts.sessionDate);
  const tpl = getReportTemplate(kind);
  const key = JSON.stringify([kind, title, sessionDate, transcript]);
  if (unfinished?.key !== key) unfinished = { key, done: new Map() };
  const mine = unfinished;

  const raw = await writeLongReport(
    { transcript, kind, title, sessionDate, label: tpl.label, sections: tpl.sections, done: mine.done, onProgress: opts.onProgress, signal: opts.signal },
    { send, pause, hidden: isDocumentHidden },
  );
  if (unfinished === mine) unfinished = null;
  if (raw === null) {
    return {
      markdown: withFullDiarization(
        emptyReportMarkdown({ kind, title, createdAt, sessionDate, transcriptHint: transcript }),
        transcript,
        kind,
      ),
      kind,
      demoMode: true,
      message: "Mode démo : squelette Markdown sans IA. Ajoutez OPENAI_API_KEY pour remplir les parties.",
    };
  }
  return {
    markdown: withFullDiarization(withSessionDate(ensureReportSections(raw, kind), kind, sessionDate), transcript, kind),
    kind,
    demoMode: false,
  };
}
