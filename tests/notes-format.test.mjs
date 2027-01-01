import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hintsFrom,
  parseNotes,
  resolveNotes,
  shownSpeakers,
  splitParagraphs,
} from "../src/lib/notes-format.ts";

const turns = (n) =>
  n.blocks
    .filter((b) => b.kind === "turn")
    .map((b) => [n.speakers[b.speaker].label, b.content.map((c) => c.text ?? c.items.join(" ")).join(" ")]);
const headings = (n) => n.blocks.filter((b) => b.kind === "heading").map((b) => b.text);

const MD = `# Séance du jour

_mercredi 30 décembre 2026 à 10:00_

## Diarisation

### Camille

Bonjour, comment allez-vous ?

### la voisine du dessus

Très bien, merci.

### Camille

Parfait.
`;

const flat = (md) => md.replace(/^#{1,6}\s+/gm, "").replace(/_([^_]+)_/g, "$1").trim();

test("Interlocuteurs Markdown", () => {
  const n = parseNotes(MD);
  assert.equal(n.title, "Séance du jour");
  assert.deepEqual(n.meta, ["mercredi 30 décembre 2026 à 10:00"]);
  assert.deepEqual(headings(n), ["Diarisation"]);
  assert.deepEqual(turns(n).map((t) => t[0]), ["Camille", "la voisine du dessus", "Camille"]);
});

test("flattened Interlocuteurs text", () => {
  const n = parseNotes(flat(MD));
  assert.equal(n.title, "Séance du jour");
  assert.deepEqual(n.meta, ["mercredi 30 décembre 2026 à 10:00"]);
  assert.deepEqual(turns(n), turns(parseNotes(MD)));
  assert.deepEqual(turns(parseNotes(flat(MD), hintsFrom(parseNotes(MD)))), turns(n));
});

test("inline, bold and timestamped speakers", () => {
  const expected = [["Camille", "Bonjour."], ["Julien", "Salut."]];
  assert.deepEqual(turns(parseNotes("Camille : Bonjour.\nJulien: Salut.")), expected);
  assert.deepEqual(turns(parseNotes("**Camille :** Bonjour.\n\n**Julien**: Salut.")), expected);
  assert.deepEqual(turns(parseNotes("- **Camille** : Bonjour.\n- **Julien** : Salut.")), expected);
  const timed = parseNotes("[00:01:02] Camille : Bonjour.\nJulien (01:10) : Salut.");
  assert.deepEqual(turns(timed), expected);
  assert.deepEqual(timed.blocks.map((b) => b.time), ["00:01:02", "01:10"]);
  const plaud = parseNotes("Speaker 1 00:00:05\nBonjour.\nSpeaker 2 00:00:09\nSalut.");
  assert.deepEqual(turns(plaud), [["Speaker 1", "Bonjour."], ["Speaker 2", "Salut."]]);
  assert.equal(plaud.blocks[0].time, "00:00:05");
});

test("sections stay headings", () => {
  const n = parseNotes("# Réunion\n\n## Budget\n\n### Locuteur 1\n\nOui.\n\n## Planning\n\n### Locuteur 2\n\nNon.");
  assert.deepEqual(headings(n), ["Budget", "Planning"]);
  assert.equal(n.turns, 2);
  const r = parseNotes("# CR\n\n## Décisions\n\n### Ouvrir le samedi matin\n\nC’est acté.");
  assert.equal(r.turns, 0);
  assert.deepEqual(headings(r), ["Décisions", "Ouvrir le samedi matin"]);
});

test("ordinary prose has no speakers", () => {
  const n = parseNotes("Note : rappeler demain.\n\nIl m’a dit une chose : je reviens.\n\nRendez-vous à 10:30.");
  assert.equal(n.turns, 0);
  assert.equal(n.blocks[0].content.length, 3);
});

test("long paragraphs split without losing words", () => {
  const long = "M. Durand a parlé du projet pendant la réunion de ce matin. ".repeat(20).trim();
  const parts = splitParagraphs(long);
  assert.ok(parts.length >= 3);
  assert.equal(parts.join(" "), long);
  assert.ok(parts.every((p) => !p.endsWith(" M.")));
  const raw = "alors voilà on continue ".repeat(100).trim();
  assert.equal(splitParagraphs(raw).join(" "), raw);
});

const result = {
  title: "Séance",
  createdAt: "2026-12-30T09:00:00Z",
  method: "demo",
  speakers: [{ id: "a", label: "Locuteur 1" }, { id: "b", label: "Locuteur 2" }],
  segments: [
    { id: "1", speakerId: "a", start: 0, end: 2, text: "Bonjour." },
    { id: "2", speakerId: "a", start: 2.5, end: 4, text: "Ça va ?" },
    { id: "3", speakerId: "b", start: 65, end: 67, text: "Oui." },
  ],
  durationSec: 67,
  rawSegmentCount: 3,
};
const md = "# Séance\n\n_30 décembre_\n\n## Diarisation\n\n### Locuteur 1\n\nBonjour.\n\n### Locuteur 1\n\nÇa va ?\n\n### Locuteur 2\n\nOui.\n";
const transcript = "Locuteur 1: Bonjour.\n\nLocuteur 1: Ça va ?\n\nLocuteur 2: Oui.";

test("structured diarization merges turns and keeps times", () => {
  const r = resolveNotes({ transcript, diarizationMd: md, diarization: result });
  assert.equal(r.from, "segments");
  assert.equal(r.coversTranscript, true);
  assert.deepEqual(turns(r.notes), [["Locuteur 1", "Bonjour. Ça va ?"], ["Locuteur 2", "Oui."]]);
  assert.equal(r.notes.blocks[1].time, "1:05–1:07");
});

test("edited Markdown wins over segments", () => {
  const r = resolveNotes({ transcript, diarizationMd: `${md}\nAjout important.`, diarization: result });
  assert.equal(r.from, "markdown");
  assert.match(turns(r.notes).at(-1)[1], /Ajout important/);
});

test("a different transcript is flagged", () => {
  assert.equal(resolveNotes({ transcript: flat(MD), diarizationMd: MD }).coversTranscript, true);
  assert.equal(resolveNotes({ transcript: "Autre texte.", diarizationMd: MD }).coversTranscript, false);
});

test("un locuteur à 0 % disparaît de la liste et du compte", () => {
  const silent = parseNotes(`# Séance

## Diarisation

### Camille

Bonjour, comment allez-vous aujourd'hui ? Je voulais revenir sur la semaine et le travail.

### Julien

Très bien merci. J'ai beaucoup pensé au travail cette semaine et à la dispute de mardi.

### Locuteur 3
`);
  assert.deepEqual(
    silent.speakers.map((s) => s.label),
    ["Camille", "Julien"],
  );
  assert.equal(silent.turns, 2);
  assert.equal(shownSpeakers(silent).length, 2);

  const tiny = parseNotes(`# Séance

## Diarisation

### Camille

${"Bonjour comment allez vous aujourd hui je voulais revenir sur la semaine et le travail. ".repeat(40)}

### Julien

${"Tres bien merci j ai beaucoup pense au travail cette semaine et a la dispute. ".repeat(40)}

### Locuteur 3

Oui.
`);
  assert.equal(tiny.speakers.some((s) => s.label === "Locuteur 3"), true);
  assert.deepEqual(
    shownSpeakers(tiny).map((s) => s.label),
    ["Camille", "Julien"],
  );
});
