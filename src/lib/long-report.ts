/**
 * Reports on long transcripts, written in steps the browser drives.
 *
 * The host cuts a request after about 24 s and refuses bodies over 512 KiB,
 * and Murmure has no database. So the browser cuts the transcript into parts,
 * has each part condensed into notes, condenses the notes again if needed,
 * then has the sections of the report written side by side from those notes.
 *
 * Shared by the browser and /api/report/step.
 */

import type { ReportKind } from "./report-templates";

/** Longest transcript summarized: well above 8 dense hours (about 700 000). BRIDGE_MAX_TEXT repeats it. */
export const REPORT_MAX_CHARS = 1_000_000;
export const REPORT_TOO_LONG =
  "Ce texte est trop long : Murmure résume au plus 1 000 000 caractères, soit plus de 8 heures d’enregistrement. Découpez-le en plusieurs textes.";

/** Up to this length one request to /api/report writes the whole report. */
export const DIRECT_MAX_CHARS: Record<ReportKind, number> = {
  resume: 14_000,
  clinique: 14_000,
  prochain: 14_000,
  facture: 14_000,
  seance: 14_000,
  reunion: 20_000,
  dipole: 14_000,
};

export const isLongReport = (transcript: string, kind: ReportKind) => transcript.trim().length > DIRECT_MAX_CHARS[kind];

/** Longest part read in one step. */
export const PART_CHARS = 16_000;
/** Text before a part, sent along so a turn cut in two keeps its speaker. */
export const CONTEXT_CHARS = 800;
/** Most notes the final writing reads; about 150 KiB at worst. */
export const NOTES_MAX_CHARS = 48_000;
/** Hard limits of one step on the server. */
export const STEP_MAX_PART = 20_000;
export const STEP_MAX_NOTES = 60_000;
export const STEP_MAX_WORDS = 700;

const NOTES_WORDS = 7_200;
const MIN_PART_WORDS = 220;
const MAX_PART_WORDS = 560;
const CONDENSE_CHARS = 10_000;
const LANES = 6;
const ATTEMPTS = 4;

/* ---------- cutting ---------- */

/** Where to cut `text` between `from` and `to`, as late as a clean break allows. */
function cutPoint(text: string, from: number, to: number): number {
  const span = text.slice(from, to);
  for (const re of [/\n\s*\n/g, /\n/g, /[.!?…]["»”)]?\s/g, /\s/g]) {
    let at = -1;
    for (let m = re.exec(span); m; m = re.exec(span)) at = m.index + m[0].length;
    if (at > 0) return from + at;
  }
  const code = text.charCodeAt(to - 1);
  return code >= 0xd800 && code <= 0xdbff ? to - 1 : to;
}

/** Consecutive parts of similar length, none over `max`, that together hold the whole text. */
export function splitTranscript(text: string, max = PART_CHARS): string[] {
  const parts: string[] = [];
  let at = 0;
  while (text.length - at > max) {
    const left = text.length - at;
    const target = Math.ceil(left / Math.ceil(left / max));
    const end = cutPoint(text, at + Math.floor(target * 0.85), at + Math.min(max, Math.ceil(target * 1.1)));
    parts.push(text.slice(at, end));
    at = end;
  }
  parts.push(text.slice(at));
  return parts;
}

/** What precedes `at`: the last speaker line and the few sentences before the cut. */
export function contextBefore(text: string, at: number): string {
  if (at <= 0) return "";
  const near = text.slice(Math.max(0, at - CONTEXT_CHARS / 2), at);
  const far = text.slice(Math.max(0, at - 12_000), Math.max(0, at - CONTEXT_CHARS / 2));
  const speakers = far.match(/^[^\n:]{1,60}[ \t]?:[ \t]/gm);
  const last = speakers?.[speakers.length - 1];
  return last && !/^[^\n:]{1,60}[ \t]?:[ \t]/m.test(near) ? `${last}[…] ${near}` : near;
}

export function partWords(count: number): number {
  return Math.max(MIN_PART_WORDS, Math.min(MAX_PART_WORDS, Math.round(NOTES_WORDS / count)));
}

/* ---------- final writing ---------- */

export type WriteGroup = {
  sections: string[];
  words: number;
  /** One stretch of a long chronological section, written apart from the others. */
  stretch?: { index: number; count: number };
};

/** Sections written in separate requests, each short enough for the time budget. */
export function writeGroups(kind: ReportKind, parts: number): WriteGroup[] {
  if (kind === "resume") return [{ sections: ["Résumé"], words: 650 }];
  if (kind === "clinique") {
    return [
      { sections: ["Analyse clinique"], words: 650 },
      { sections: ["Hypothèses"], words: 400 },
    ];
  }
  if (kind === "prochain") return [{ sections: ["Travail pour le prochain patient"], words: 500 }];
  if (kind === "facture") {
    return [
      { sections: ["Date", "Personnes", "Prestation"], words: 400 },
      { sections: ["Durée", "Montant", "Mentions"], words: 350 },
    ];
  }
  if (kind === "dipole") {
    return [
      { sections: ["Résumé"], words: 650 },
      { sections: ["Les décisions"], words: 500 },
    ];
  }
  if (kind === "reunion") {
    const count = Math.max(2, Math.min(3, parts));
    return [
      { sections: ["Présents", "Sujets abordés"], words: 650 },
      ...Array.from({ length: count }, (_, index) => ({
        sections: ["Discussion"],
        words: Math.round(1_200 / count),
        stretch: { index, count },
      })),
      { sections: ["Décisions"], words: 650 },
      { sections: ["En attentes", "Sujets à aborder pour la fois d’après"], words: 450 },
    ];
  }
  return [
    { sections: ["Date", "Numéro de séance", "Sujets abordés"], words: 650 },
    { sections: ["Analyse clinique"], words: 650 },
    { sections: ["Hypothèses", "Pour la prochaine séance"], words: 500 },
  ];
}

/** The notes one group reads. */
export function groupNotes(notes: string[], group: WriteGroup): string {
  const label = (n: string, i: number) => `[Partie ${i + 1}/${notes.length}]\n${n}`;
  const all = notes.map(label);
  if (!group.stretch) return all.join("\n\n");
  const { index, count } = group.stretch;
  // Even stretches by length, each with at least one part.
  const total = all.reduce((n, s) => n + s.length, 0);
  const cuts = [0];
  let at = 0;
  let seen = 0;
  for (let c = 1; c < count; c++) {
    const last = all.length - (count - c);
    do seen += all[at++]!.length;
    while (at < last && seen + all[at]!.length / 2 < (total * c) / count);
    cuts.push(at);
  }
  cuts.push(all.length);
  return all.slice(cuts[index], cuts[index + 1]).join("\n\n");
}

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const unfence = (s: string) => s.replace(/^\s*```[a-z]*\s*\n/i, "").replace(/\n```\s*$/, "").trim();

/** Bodies of the sections one group wrote. */
export function readSections(output: string, sections: string[]): Map<string, string> {
  const found = new Map<string, string[]>();
  const loose: string[] = [];
  let current: string[] | null = null;
  for (const line of unfence(output).split("\n")) {
    const h = line.match(/^\s*(#{1,4})\s+(.+?)\s*#*\s*$/) ?? line.match(/^\s*()\*\*([^*]+)\*\*\s*:?\s*$/);
    const name = h ? sections.find((s) => norm(s) === norm(h[2]!.replace(/^\d+[.)]\s*/, ""))) : undefined;
    if (name) {
      current = found.get(name) ?? [];
      found.set(name, current);
      continue;
    }
    if (h && h[1] === "#") continue;
    // Sub-headings stay below the report's own sections.
    const kept = h && h[1] === "##" ? `### ${h[2]}` : line;
    (current ?? loose).push(kept);
  }
  const out = new Map<string, string>();
  found.forEach((lines, name) => out.set(name, lines.join("\n").trim()));
  const rest = loose.join("\n").trim();
  if (rest && !found.size && sections.length === 1) out.set(sections[0]!, rest);
  return out;
}

/** Drop the unfinished end of an answer that was cut short. */
export function trimCut(text: string): string {
  const t = text.trimEnd();
  const sentence = Math.max(t.lastIndexOf(". "), t.lastIndexOf(".\n"), t.lastIndexOf("! "), t.lastIndexOf("? "));
  const line = t.lastIndexOf("\n");
  const end = Math.max(sentence >= 0 ? sentence + 1 : -1, line);
  return (end > t.length / 2 ? t.slice(0, end) : t).trim();
}

/* ---------- driving the steps ---------- */

export type StepRequest = {
  step: "notes" | "condense" | "write";
  kind: ReportKind;
  title: string;
  sessionDate?: string;
  text: string;
  words: number;
  /** notes: what precedes the part, and where it sits. */
  context?: string;
  index?: number;
  count?: number;
  /** write: which group, and how many parts of notes there are. */
  group?: number;
  parts?: number;
};

export type StepAnswer = { text?: string; cut?: boolean; demoMode?: boolean };

export class StepError extends Error {
  retry: boolean;
  /** The model ran out of time: ask for less. */
  slow: boolean;
  waitMs: number;
  constructor(message: string, opts: { retry?: boolean; slow?: boolean; waitMs?: number } = {}) {
    super(message);
    this.name = "StepError";
    this.retry = opts.retry ?? false;
    this.slow = opts.slow ?? false;
    this.waitMs = opts.waitMs ?? 0;
  }
}

export type LongProgress = {
  phase: "notes" | "condense" | "write";
  done: number;
  total: number;
  /** 0 to 1 over the whole run. */
  share: number;
  retrying: boolean;
};

export function progressLabel(p: LongProgress): string {
  const what =
    p.phase === "notes"
      ? `Lecture du texte : ${p.done} / ${p.total} parties`
      : p.phase === "condense"
        ? `Synthèse des notes : ${p.done} / ${p.total}`
        : `Rédaction du compte rendu : ${p.done} / ${p.total} blocs`;
  return p.retrying ? `${what} — nouvel essai…` : what;
}

export type LongDeps = {
  send: (req: StepRequest, signal?: AbortSignal) => Promise<StepAnswer>;
  /** Pause before another try; waits for the page to be visible again. */
  pause: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Whether a failure came from the page being in the background. */
  hidden?: () => boolean;
};

export type LongOptions = {
  transcript: string;
  kind: ReportKind;
  title: string;
  sessionDate?: string;
  label: string;
  sections: string[];
  /** Steps already done by an earlier, failed run of the same request. */
  done?: Map<string, string>;
  onProgress?: (p: LongProgress) => void;
  signal?: AbortSignal;
};

class Demo extends Error {}

const cancelled = () => new StepError("Rédaction annulée.");

/** The report on the whole transcript, or null when the server has no AI. */
export async function writeLongReport(opts: LongOptions, deps: LongDeps): Promise<string | null> {
  const transcript = opts.transcript.trim();
  if (transcript.length > REPORT_MAX_CHARS) throw new StepError(REPORT_TOO_LONG);
  const memo = opts.done ?? new Map<string, string>();
  const base = { kind: opts.kind, title: opts.title.slice(0, 300), sessionDate: opts.sessionDate || undefined };
  const stop = new AbortController();
  const abort = () => stop.abort();
  if (opts.signal?.aborted) throw cancelled();
  opts.signal?.addEventListener("abort", abort);

  let progress: LongProgress = { phase: "notes", done: 0, total: 0, share: 0, retrying: false };
  let span: [number, number] = [0, 0.7];
  const tell = (patch: Partial<LongProgress>) => {
    if (stop.signal.aborted) return;
    progress = { ...progress, ...patch };
    progress.share = Math.max(progress.share, span[0] + ((span[1] - span[0]) * progress.done) / Math.max(1, progress.total));
    opts.onProgress?.(progress);
  };

  /** One step with retries. `cut` survives only when nothing smaller can be asked. */
  async function step(req: StepRequest, canSplit: boolean): Promise<{ text: string; cut: boolean }> {
    let words = req.words;
    let best = "";
    let failures = 0;
    let pauses = 0;
    for (;;) {
      if (stop.signal.aborted) throw cancelled();
      let wait = 0;
      try {
        const answer = await deps.send({ ...req, words }, stop.signal);
        if (answer.demoMode) throw new Demo();
        const text = (answer.text ?? "").trim();
        if (text && !answer.cut) return { text, cut: false };
        if (text) {
          if (canSplit) return { text, cut: true };
          best = trimCut(text);
          failures += 1;
          if (failures >= 2) return { text: best, cut: true };
          words = Math.round(words * 0.65);
          tell({ retrying: true });
          continue;
        }
        throw new StepError("Réponse vide du service de rédaction.", { retry: true });
      } catch (err) {
        if (err instanceof Demo) throw err;
        if (stop.signal.aborted) throw cancelled();
        const e = err instanceof StepError ? err : new StepError("Connexion interrompue pendant la rédaction.", { retry: true });
        if (!e.retry) throw e;
        if (deps.hidden?.() && pauses < 20) {
          pauses += 1;
        } else {
          if (e.slow && canSplit) return { text: "", cut: true };
          failures += 1;
          if (failures >= ATTEMPTS) {
            if (best) return { text: best, cut: true };
            throw e;
          }
          if (e.slow) words = Math.round(words * 0.7);
          wait = Math.max(e.waitMs, Math.min(8_000, 1_000 * 2 ** (failures - 1)));
        }
      }
      tell({ retrying: true });
      await deps.pause(wait, stop.signal);
    }
  }

  async function once(key: string, run: () => Promise<string>): Promise<string> {
    const known = memo.get(key);
    if (known !== undefined) return known;
    const text = await run();
    memo.set(key, text);
    return text;
  }

  /** Notes on one part; a part too heavy for one request is read in halves. */
  function read(text: string, context: string, words: number, index: number, count: number, depth: number, key: string): Promise<string> {
    return once(`n${key}`, async () => {
      const canSplit = depth < 2 && text.length > 3_000;
      const got = await step({ ...base, step: "notes", text, context, words, index, count }, canSplit);
      if (!got.cut || !canSplit) return got.text;
      const halves = splitTranscript(text, Math.ceil(text.length * 0.6));
      const each = Math.max(120, Math.round(words * 0.6));
      const out: string[] = [];
      let at = 0;
      for (const half of halves) {
        out.push(await read(half, at ? contextBefore(text, at) : context, each, index, count, depth + 1, `${key}.${at}`));
        at += half.length;
      }
      return out.join("\n");
    });
  }

  async function all<T, R>(phase: LongProgress["phase"], range: [number, number], items: T[], run: (item: T, i: number) => Promise<R>): Promise<R[]> {
    span = range;
    tell({ phase, done: 0, total: items.length, retrying: false });
    const out: R[] = new Array(items.length);
    let next = 0;
    let failure: unknown = null;
    const lane = async () => {
      while (next < items.length && !stop.signal.aborted) {
        const i = next++;
        try {
          out[i] = await run(items[i]!, i);
          tell({ done: progress.done + 1, retrying: false });
        } catch (err) {
          failure ??= err;
          stop.abort();
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(LANES, items.length) }, lane));
    if (opts.signal?.aborted) throw cancelled();
    if (failure) throw failure;
    return out;
  }

  try {
    const parts = splitTranscript(transcript, Math.min(PART_CHARS, Math.ceil(transcript.length * 0.6)));
    const starts: number[] = [];
    let offset = 0;
    for (const p of parts) {
      starts.push(offset);
      offset += p.length;
    }
    const words = partWords(parts.length);
    let notes = await all("notes", [0, 0.7], parts, (p, i) => read(p, contextBefore(transcript, starts[i]!), words, i, parts.length, 0, String(i)));

    const size = (list: string[]) => list.reduce((n, s) => n + s.length + 20, 0);
    for (let round = 0; size(notes) > NOTES_MAX_CHARS; round++) {
      if (round >= 3) throw new StepError("Les notes de ce texte restent trop longues pour être résumées.");
      const groups: string[][] = [];
      const target = Math.min(CONDENSE_CHARS, Math.ceil(size(notes) / Math.ceil(size(notes) / CONDENSE_CHARS)));
      for (const n of notes) {
        const last = groups[groups.length - 1];
        if (last && size(last) < target && size(last) + n.length < CONDENSE_CHARS * 2) last.push(n);
        else groups.push([n]);
      }
      // About 7 characters a word; aim well under the limit.
      const each = Math.max(120, Math.min(STEP_MAX_WORDS, Math.floor((NOTES_MAX_CHARS * 0.8) / 7 / groups.length)));
      notes = await all("condense", [0.7, 0.8], groups, (g, i) => {
        const text = g.join("\n\n");
        return once(`c${round}:${i}:${text.length}`, async () => (await step({ ...base, step: "condense", text, words: each, index: i, count: groups.length }, false)).text);
      });
    }

    const groups = writeGroups(opts.kind, notes.length);
    const written = await all("write", [0.8, 1], groups, (g, i) =>
      once(`w${i}:${notes.length}`, async () => {
        const req: StepRequest = { ...base, step: "write", text: groupNotes(notes, g), words: g.words, group: i, parts: notes.length };
        const got = await step(req, false);
        const found = readSections(got.text, g.sections);
        if (g.sections.every((s) => found.get(s))) return got.text;
        return (await step(req, false)).text;
      }),
    );

    const bodies = new Map<string, string[]>();
    groups.forEach((g, i) => {
      readSections(written[i]!, g.sections).forEach((body, name) => {
        if (body) bodies.set(name, [...(bodies.get(name) ?? []), body]);
      });
    });
    const sections = opts.sections.map((s) => `## ${s}\n\n${bodies.get(s)?.join("\n\n") ?? "_À compléter_"}`);
    return `# ${opts.label}\n\n${sections.join("\n\n")}\n`;
  } catch (err) {
    if (err instanceof Demo) return null;
    throw err;
  } finally {
    opts.signal?.removeEventListener("abort", abort);
  }
}
