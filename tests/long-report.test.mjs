import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONTEXT_CHARS,
  DIRECT_MAX_CHARS,
  groupNotes,
  isLongReport,
  NOTES_MAX_CHARS,
  PART_CHARS,
  readSections,
  REPORT_MAX_CHARS,
  splitTranscript,
  STEP_MAX_NOTES,
  STEP_MAX_PART,
  STEP_MAX_WORDS,
  StepError,
  trimCut,
  writeGroups,
  writeLongReport,
} from "../src/lib/long-report.ts";
import { getReportTemplate, REPORT_KIND_LIST } from "../src/lib/report-templates.ts";

function transcript(chars) {
  const turns = [];
  let n = 0;
  for (let i = 0; n < chars; i++) {
    const t = `${i % 2 ? "Julien" : "Camille"}: Tour numéro ${i}. Nous parlons de l’organisation de la semaine et des projets à venir.\n\n`;
    turns.push(t);
    n += t.length;
  }
  return `${turns.join("").slice(0, chars - 20)} FIN-DU-TEXTE`;
}

const options = (text, kind = "seance", more = {}) => {
  const tpl = getReportTemplate(kind);
  return { transcript: text, kind, title: "Essai", label: tpl.label, sections: tpl.sections, ...more };
};

function fake(hook = () => undefined) {
  const calls = [];
  return {
    calls,
    pause: async () => undefined,
    send: async (req) => {
      calls.push(req);
      assert.ok(req.words >= 20 && req.words <= STEP_MAX_WORDS && Number.isInteger(req.words));
      assert.ok(req.text.length <= (req.step === "notes" ? STEP_MAX_PART : STEP_MAX_NOTES));
      assert.ok((req.context ?? "").length <= CONTEXT_CHARS);
      assert.ok(Buffer.byteLength(JSON.stringify(req)) < 256 * 1024);
      const forced = await hook(req, calls.length);
      if (forced) return forced;
      if (req.step === "write") {
        const g = writeGroups(req.kind, req.parts)[req.group];
        return { text: g.sections.map((s) => `## ${s}\n\n${req.text.includes("FIN-DU-TEXTE") ? "avec la fin" : "sans la fin"}`).join("\n\n") };
      }
      const filler = "- note de travail.\n".repeat(Math.floor((req.words * 7) / 19));
      return { text: `${filler}${req.text.includes("FIN-DU-TEXTE") ? "- FIN-DU-TEXTE" : ""}` };
    },
  };
}

test("short texts keep the single request", () => {
  for (const kind of REPORT_KIND_LIST) {
    assert.equal(isLongReport("a".repeat(DIRECT_MAX_CHARS[kind]), kind), false);
    assert.equal(isLongReport("a".repeat(DIRECT_MAX_CHARS[kind] + 1), kind), true);
  }
});

test("parts hold the whole text and stay within size", () => {
  for (const text of [transcript(14_001), transcript(16_500), transcript(60_000), "mot ".repeat(20_000), "x".repeat(50_000), "😀".repeat(20_000)]) {
    const parts = splitTranscript(text);
    assert.equal(parts.join(""), text);
    for (const p of parts) {
      assert.ok(p.length > 0 && p.length <= PART_CHARS);
      assert.ok(p.isWellFormed());
    }
  }
  assert.ok(splitTranscript(transcript(60_000))[0].endsWith("\n\n"));
});

test("every template is written in full from the whole transcript", async () => {
  const text = transcript(60_000);
  for (const kind of REPORT_KIND_LIST) {
    const deps = fake();
    const seen = [];
    const md = await writeLongReport(options(text, kind, { onProgress: (p) => seen.push(p) }), deps);
    const read = deps.calls.filter((c) => c.step === "notes").sort((a, b) => a.index - b.index);
    assert.equal(read.map((c) => c.text).join(""), text);
    const tpl = getReportTemplate(kind);
    assert.ok(md.startsWith(`# ${tpl.label}\n`));
    assert.deepEqual([...md.matchAll(/^## (.+)$/gm)].map((m) => m[1]), tpl.sections);
    assert.equal(md.split("avec la fin").length - 1, tpl.sections.length);
    assert.equal(seen.at(-1).share, 1);
    assert.ok(seen.every((p, i) => i === 0 || p.share >= seen[i - 1].share));
  }
});

test("a text just over the limit is still read in parts", async () => {
  const deps = fake();
  await writeLongReport(options(transcript(14_500)), deps);
  assert.ok(deps.calls.filter((c) => c.step === "notes").length >= 2);
});

test("the longest transcript is condensed before writing, and longer ones are refused", async () => {
  const deps = fake();
  const md = await writeLongReport(options(transcript(REPORT_MAX_CHARS), "reunion"), deps);
  assert.ok(deps.calls.some((c) => c.step === "condense"));
  assert.ok(deps.calls.find((c) => c.step === "write").text.length <= NOTES_MAX_CHARS);
  assert.ok(md.includes("avec la fin"));
  await assert.rejects(writeLongReport(options("a".repeat(REPORT_MAX_CHARS + 1)), fake()), /trop long/);
});

test("stretches of the discussion cover every part once", () => {
  for (const n of [2, 3, 7, 20]) {
    const notes = Array.from({ length: n }, (_, i) => `n${i};`);
    const joined = writeGroups("reunion", n).filter((g) => g.stretch).map((g) => groupNotes(notes, g)).join("\n");
    assert.deepEqual(joined.match(/n\d+;/g), notes);
  }
});

test("failed steps are retried and a lasting failure can resume", async () => {
  const text = transcript(60_000);
  const flaky = fake((req, n) => {
    if (n < 4) throw new StepError("indisponible", { retry: true });
    if (n === 5) throw new TypeError("Load failed");
  });
  assert.ok((await writeLongReport(options(text), flaky)).includes("avec la fin"));

  const done = new Map();
  const broken = fake((req) => {
    if (req.step === "write") throw new StepError("indisponible", { retry: true });
  });
  await assert.rejects(writeLongReport(options(text, "seance", { done }), broken), /indisponible/);
  const again = fake();
  await writeLongReport(options(text, "seance", { done }), again);
  assert.ok(again.calls.every((c) => c.step === "write"));

  const refused = fake(() => {
    throw new StepError("refusé");
  });
  await assert.rejects(writeLongReport(options(text), refused), /refusé/);
  assert.ok(refused.calls.length <= 6);
});

test("a part too slow is read in halves and a slow section is shortened", async () => {
  const text = transcript(30_000);
  const deps = fake((req) => {
    if (req.step === "notes" && req.text.length > 12_000) return { text: "- début", cut: true };
    if (req.step === "write" && req.words > 350) throw new StepError("lent", { retry: true, slow: true });
  });
  const md = await writeLongReport(options(text), deps);
  assert.ok(md.includes("avec la fin"));
  assert.ok(!md.includes("À compléter"));
});

test("demo mode and cancelling stop the run", async () => {
  assert.equal(await writeLongReport(options(transcript(30_000)), fake(() => ({ demoMode: true }))), null);
  const stop = new AbortController();
  const deps = fake(() => stop.abort());
  await assert.rejects(writeLongReport(options(transcript(30_000), "seance", { signal: stop.signal }), deps), /annulée/);
});

test("sections are read from loose answers", () => {
  const got = readSections("```markdown\n# Titre\n## Hypotheses :\n- a\n## Détail\nb\n**Pour la prochaine seance**\nc\n```", ["Hypothèses", "Pour la prochaine séance"]);
  assert.equal(got.get("Hypothèses"), "- a\n### Détail\nb");
  assert.equal(got.get("Pour la prochaine séance"), "c");
  assert.equal(readSections("Texte seul.", ["Résumé"]).get("Résumé"), "Texte seul.");
  assert.equal(trimCut("- une première ligne.\n- une seconde li"), "- une première ligne.");
});
