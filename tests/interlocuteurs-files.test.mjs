import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as theirs from "../apps/interlocuteurs/src/lib/murmure-bridge.ts";
import { fileDiarization, fileTranscript, isBridgeFile } from "../src/lib/interlocuteurs-file.ts";
import * as ours from "../src/lib/murmure-bridge.ts";
import { REPORT_MAX_CHARS } from "../src/lib/long-report.ts";
import { parseNotes, resolveNotes } from "../src/lib/notes-format.ts";
import { emptyReportMarkdown, ensureReportSections, sessionDate, withSessionDate } from "../src/lib/report-templates.ts";

const HEAD = "# Séance du jour\n\n**Date** : mercredi 30 décembre 2026 à 16:30\n\n**Durée** : 12 min 30 s\n\n**Locuteurs** : Camille, la voisine du dessus\n\n";
const MD = `${HEAD}## Diarisation\n\n### Camille\n\nBonjour, comment allez-vous ?\n\n### la voisine du dessus\n\nTrès bien, merci.\n`;
const file = {
  id: "dia_12345678",
  filename: "2026-12-30_Seance_du_jour.md",
  title: "Séance du jour",
  startedAt: "2026-12-30T15:30:00.000Z",
  durationSec: 750,
  speakers: ["Camille", "la voisine du dessus"],
  speakerCount: 2,
  size: MD.length,
  updatedAt: "2026-12-30T15:30:00.000Z",
};
const content = {
  file,
  content: MD,
  segments: {
    method: "gpt-4o-transcribe-diarize",
    speakers: file.speakers,
    list: [
      [0, 0, 2000, "Bonjour, comment allez-vous ?", 0],
      [1, 3000, 5000, "Très bien, merci.", 1],
    ],
  },
};

test("both apps share the same exchange code", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8").replace(/^ \* Keep identical.*$/m, "");
  assert.equal(read("../src/lib/murmure-bridge.ts"), read("../apps/interlocuteurs/src/lib/murmure-bridge.ts"));
  for (const p of ["../src/app/api/interlocuteurs/route.ts", "../apps/interlocuteurs/src/lib/viewer-tag.ts"]) {
    assert.ok(read(p).includes("`interlocuteurs-murmure-v1|${nonce}|$"));
  }
});

test("an answer sealed by Interlocuteurs opens only in the tab that asked", async () => {
  const keys = await ours.newBridgeKeys();
  const nonce = ours.newBridgeNonce();
  const ask = { nonce, viewer: "0".repeat(32), key: keys.publicKey, surface: "mobile", offset: 0, fileId: null };
  assert.deepEqual(theirs.parseBridgeQuery(ours.bridgeQuery(ask)), ask);
  const answer = { nonce, viewer: ask.viewer, list: { files: [file], more: false, offset: 0 }, contents: [content] };
  const sealed = await theirs.sealAnswer(answer, keys.publicKey);
  assert.match(sealed, /^[A-Za-z0-9_.-]+$/);
  assert.ok(ours.isSealedAnswer(sealed) && !ours.isSealedAnswer("choix-du-plan"));
  assert.deepEqual(await ours.openAnswer(sealed, nonce, keys.privateKey), answer);
  await assert.rejects(ours.openAnswer(sealed, nonce, (await ours.newBridgeKeys()).privateKey));
  await assert.rejects(ours.openAnswer(sealed, ours.newBridgeNonce(), keys.privateKey));
  await assert.rejects(ours.openAnswer("n'importe quoi", nonce, keys.privateKey));
});

test("the transcript reads like the handoff's", () => {
  assert.equal(fileTranscript(MD), "Camille: Bonjour, comment allez-vous ?\n\nla voisine du dessus: Très bien, merci.");
  assert.equal(fileTranscript(`${HEAD}## Diarisation\n\nTexte **libre**.\n`), "Texte libre.");
  assert.ok(isBridgeFile(file));
  assert.ok(!isBridgeFile({ ...file, startedAt: "hier" }));
});

test("the file's details show as details and the timed turns are kept", () => {
  const notes = parseNotes(MD);
  assert.equal(notes.title, "Séance du jour");
  assert.deepEqual(notes.meta, ["Date : mercredi 30 décembre 2026 à 16:30", "Durée : 12 min 30 s", "Locuteurs : Camille, la voisine du dessus"]);
  assert.equal(notes.turns, 2);

  const diarization = fileDiarization(content);
  assert.equal(diarization.segments[1].start, 3);
  assert.equal(diarization.segments[1].overlap, true);
  const transcript = fileTranscript(MD);
  const full = resolveNotes({ transcript, diarizationMd: MD.trim(), diarization });
  assert.equal(full.from, "segments");
  assert.ok(full.coversTranscript);

  const alone = resolveNotes({ transcript, diarizationMd: MD.trim() });
  assert.equal(alone.from, "markdown");
  assert.ok(alone.coversTranscript);

  const edited = MD.replace("merci", "merci beaucoup");
  assert.equal(resolveNotes({ transcript: fileTranscript(edited), diarizationMd: edited, diarization }).from, "markdown");
});

test("an edited file shows once", () => {
  const edited = MD.replace("merci", "merci beaucoup");
  assert.ok(resolveNotes({ transcript: fileTranscript(edited), diarizationMd: edited, diarization: fileDiarization(content) }).coversTranscript);
});

test("the session date comes from the file or the handoff", () => {
  const date = "mercredi 30 décembre 2026 à 16:30";
  assert.equal(sessionDate({ markdown: MD }), date);
  assert.equal(sessionDate({ transcript: MD.replace(/^# |\*\*/gm, "") }), date);
  assert.equal(sessionDate({ markdown: MD.replace(date, "12 mars 2026"), recordedAt: file.startedAt }), "12 mars 2026");
  assert.equal(sessionDate({ markdown: "### Alice\n\nBonjour", recordedAt: file.startedAt }), date);
  assert.equal(sessionDate({ transcript: "Date : 3 mai\n\nAlice : bonjour" }), "");
  assert.equal(sessionDate({ recordedAt: "hier" }), "");
});

test("a report without a date gets the session date", () => {
  const date = "mercredi 30 décembre 2026 à 16:30";
  const shown = "Mercredi 30 décembre 2026 à 16:30";
  const report = (d) => `# Compte rendu de séance\n\n## Date\n\n${d}\n\n## Numéro de séance\n\nNon précisé dans le texte\n`;
  for (const d of ["Non précisé dans le texte", "- Non précisé dans le texte.", "_À compléter_", ""]) {
    assert.equal(withSessionDate(report(d), "seance", date), report(shown));
  }
  assert.equal(withSessionDate(report("12 mars 2026"), "seance", date), report("12 mars 2026"));
  assert.equal(withSessionDate(report("x"), "seance", ""), report("x"));
  assert.ok(withSessionDate(ensureReportSections("# CR\n\n## Hypothèses\n\nRien", "seance"), "seance", date).includes(shown));
  const other = withSessionDate("# Compte rendu de dipôle\n\n## Résumé\n\nTexte\n", "dipole", date);
  assert.equal(other, `# Compte rendu de dipôle\n\n**Date :** ${shown}\n\n## Résumé\n\nTexte\n`);
  assert.equal(withSessionDate(other, "dipole", date), other);
  assert.ok(emptyReportMarkdown({ kind: "seance", title: "t", createdAt: "2020-01-01", sessionDate: date }).includes(`## Date\n\n${shown}`));
});

test("the size limit matches what Murmure summarizes", () => {
  assert.equal(REPORT_MAX_CHARS, ours.BRIDGE_MAX_TEXT);
  const client = readFileSync(new URL("../src/lib/interlocuteurs-client.ts", import.meta.url), "utf8");
  assert.ok(client.includes(REPORT_MAX_CHARS.toLocaleString("en-US").replace(/,/g, " ")));
});
