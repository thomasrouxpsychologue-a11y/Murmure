import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cutsForPartCount,
  cutsFromEndMarker,
  cutsFromMarkers,
  findCutByClock,
  findCutByPassage,
  insertCutLine,
  listNarrationPoints,
  moveCutLine,
  partsFromCutLines,
  removeCutLine,
  sessionSplitSource,
  splitSessions,
} from "../src/lib/session-parts.ts";

const ONE = `# Séance du matin

## Diarisation

### Camille
[00:00]
Bonjour, comment s’est passée la semaine ?

### Patient
[04:10]
J’ai beaucoup pensé au travail, et à la dispute de mardi.

### Camille
[12:30]
On peut reprendre cette dispute, et ce qui s’est passé ensuite.

### Patient
[18:05]
Le soir, j’étais plus calme. Le sommeil a été meilleur.
`;

test("une coupe manuelle à un passage donne deux parties", () => {
  const found = findCutByPassage(ONE, "On peut reprendre cette dispute");
  assert.equal(found.ok, true);
  if (!found.ok) return;
  const parts = partsFromCutLines(ONE, [found.line]);
  assert.equal(parts.length, 2);
  assert.match(parts[0].transcript, /dispute de mardi/);
  assert.doesNotMatch(parts[0].transcript, /On peut reprendre/);
  assert.match(parts[1].transcript, /On peut reprendre/);
  assert.match(parts[1].text, /sommeil/);
});

test("une coupe à un horodatage vise le tour de cet instant", () => {
  const found = findCutByClock(ONE, "12:30");
  assert.equal(found.ok, true);
  if (!found.ok) return;
  const parts = partsFromCutLines(ONE, [found.line]);
  assert.equal(parts.length, 2);
  assert.match(parts[1].text, /12:30/);
  assert.doesNotMatch(parts[0].text, /12:30/);
});

test("plusieurs coupes manuelles donnent autant de parties", () => {
  const a = findCutByPassage(ONE, "dispute de mardi");
  const b = findCutByClock(ONE, "18:05");
  assert.equal(a.ok && b.ok, true);
  if (!a.ok || !b.ok) return;
  let cuts = insertCutLine([], a.line, ONE.split("\n").length);
  cuts = insertCutLine(cuts ?? [], b.line, ONE.split("\n").length);
  assert.ok(cuts && cuts.length === 2);
  const parts = partsFromCutLines(ONE, cuts);
  assert.equal(parts.length, 3);
});

test("retirer une coupe automatique recolle les parties", () => {
  const two = `${ONE}\n# Séance suivante\n\n## Diarisation\n\n### Camille\n\nOn reprend aujourd’hui sur le sommeil.\n\n### Patient\n\nLes nuits sont plus calmes depuis jeudi.\n`;
  const split = splitSessions(two);
  assert.equal(split.multiple, true);
  assert.ok(split.cuts.length >= 1);
  const kept = removeCutLine(split.cuts, split.cuts[0]);
  const parts = partsFromCutLines(two, kept);
  assert.equal(parts.length, kept.length + 1);
});

test("les points du texte suivent les tours de parole", () => {
  const points = listNarrationPoints(ONE);
  assert.ok(points.length >= 3);
  assert.ok(points.some((p) => p.time === "12:30" && p.speaker === "Camille"));
  const clock = findCutByClock(ONE, "12:30");
  assert.equal(clock.ok, true);
  if (clock.ok) {
    const parts = partsFromCutLines(ONE, [clock.line]);
    assert.match(parts[1].text, /^### Camille/m);
  }
});

test("le nombre de parties indiqué découpe le texte en autant de parties", () => {
  const found = cutsForPartCount(ONE, "3");
  assert.equal(found.ok, true);
  if (!found.ok) return;
  assert.equal(found.partCount, 3);
  assert.equal(found.cuts.length, 2);
  const parts = partsFromCutLines(ONE, found.cuts);
  assert.equal(parts.length, 3);
  assert.match(parts[0].text, /comment s’est passée/);
  assert.match(parts[2].text, /sommeil/);
});

test("déplacer une coupe de mots-clés change les deux parties", () => {
  const text = `### Camille

Bonjour, comment s’est passée la semaine ? On reprend le travail et la dispute de mardi, avec ce qui s’est passé ensuite à la maison. Au revoir, à bientôt. Bonjour, on reprend aujourd’hui sur le sommeil. Les nuits ont-elles été plus calmes depuis jeudi ?

### Patient

Les nuits sont plus calmes depuis jeudi. J’ai gardé le même horaire, et la dispute n’est plus revenue.
`;
  const split = splitSessions(text);
  assert.equal(split.multiple, true);
  assert.equal(split.cuts.length, 1);
  const prepared = sessionSplitSource(text);
  const later = findCutByPassage(prepared, "Les nuits sont plus calmes");
  assert.equal(later.ok, true);
  if (!later.ok) return;
  const moved = moveCutLine(split.cuts, split.cuts[0], later.line, prepared.split("\n").length);
  assert.ok(moved);
  const parts = partsFromCutLines(text, moved);
  assert.equal(parts.length, 2);
  assert.match(parts[0].transcript, /on reprend aujourd’hui sur le sommeil/);
  assert.doesNotMatch(parts[1].transcript, /sommeil/);
  assert.match(parts[1].transcript, /Les nuits sont plus calmes/);
});

test("un marqueur de début et un marqueur de fin délimitent une partie", () => {
  const points = listNarrationPoints(ONE);
  assert.ok(points.length >= 4);
  assert.equal(points[0].speaker, "Camille");
  const start = points[1];
  const end = points[2];
  const found = cutsFromMarkers(ONE, start.line, end.line, []);
  assert.equal(found.ok, true);
  if (!found.ok) return;
  const parts = partsFromCutLines(ONE, found.cuts);
  assert.equal(parts.length, 3);
  assert.match(parts[0].transcript, /comment s’est passée/);
  assert.doesNotMatch(parts[1].transcript, /comment s’est passée/);
  assert.match(parts[1].transcript, /dispute de mardi/);
  assert.match(parts[1].transcript, /On peut reprendre/);
  assert.doesNotMatch(parts[1].transcript, /sommeil/);
  assert.match(parts[2].text, /sommeil/);
  assert.match(parts[2].text, /### Patient/);
});

test("les marqueurs coupent même si une coupe existait dans l’intervalle", () => {
  const text = `### Camille

On peut revenir sur ce qui s’est passé ensuite, concrètement, dans ces soirs plus calmes.

### Léa

Oui, et ce qui s’est passé ensuite à la maison, avec les enfants, a aussi pesé.

### Nora

Passons au budget de l’équipe. Il reste douze mille euros pour l’année.

### Marc

On peut financer la formation, pas le mobilier du bureau.

### Nora

Décision : formation oui, mobilier plus tard cette année.
`;
  const points = listNarrationPoints(text);
  assert.equal(points[0]?.speaker, "Camille");
  const start = points.find((p) => p.speaker === "Léa");
  const end = points.find((p) => p.speaker === "Marc");
  assert.ok(start && end);
  const auto = splitSessions(text);
  const found = cutsFromMarkers(text, start.line, end.line, auto.cuts);
  assert.equal(found.ok, true);
  if (!found.ok) return;
  const parts = partsFromCutLines(text, found.cuts);
  const marked = parts.find((p) => /Oui, et ce qui s’est passé/.test(p.transcript) && /financer la formation/.test(p.transcript));
  assert.ok(marked);
  assert.doesNotMatch(marked.transcript, /On peut revenir/);
  assert.doesNotMatch(marked.transcript, /formation oui/);
  assert.match(marked.text, /budget de l’équipe/);
});

test("un marqueur de fin seul termine la partie en cours", () => {
  const points = listNarrationPoints(ONE);
  assert.ok(points.length >= 4);
  const end = points[1];
  const found = cutsFromEndMarker(ONE, end.line, []);
  assert.equal(found.ok, true);
  if (!found.ok) return;
  const parts = partsFromCutLines(ONE, found.cuts);
  assert.equal(parts.length, 2);
  assert.match(parts[0].transcript, /comment s’est passée/);
  assert.match(parts[0].transcript, /dispute de mardi/);
  assert.doesNotMatch(parts[0].transcript, /On peut reprendre/);
  assert.match(parts[1].transcript, /On peut reprendre/);
  assert.match(parts[1].text, /sommeil/);
  assert.doesNotMatch(parts[1].transcript, /dispute de mardi/);
});

test("le texte après un marqueur de fin commence la partie suivante", () => {
  const points = listNarrationPoints(ONE);
  const end = points[2];
  const found = cutsFromEndMarker(ONE, end.line, []);
  assert.equal(found.ok, true);
  if (!found.ok) return;
  assert.equal(found.endCut, points[3].line);
  const parts = partsFromCutLines(ONE, found.cuts);
  assert.equal(parts.length, 2);
  assert.match(parts[1].text, /### Patient/);
  assert.match(parts[1].transcript, /sommeil/);
  assert.doesNotMatch(parts[0].transcript, /sommeil/);
});

test("un marqueur de fin sur le dernier tour ne coupe pas", () => {
  const points = listNarrationPoints(ONE);
  const end = points[points.length - 1];
  const found = cutsFromEndMarker(ONE, end.line, []);
  assert.equal(found.ok, false);
  if (found.ok) return;
  assert.match(found.error, /déjà à la fin/);
});

test("un marqueur de fin sur le dernier tour garde tout ce tour", () => {
  const points = listNarrationPoints(ONE);
  const start = points[1];
  const end = points[points.length - 1];
  const found = cutsFromMarkers(ONE, start.line, end.line, []);
  assert.equal(found.ok, true);
  if (!found.ok) return;
  const parts = partsFromCutLines(ONE, found.cuts);
  const last = parts[parts.length - 1];
  assert.match(last.text, /### Patient/);
  assert.match(last.text, /sommeil/);
});

test("sans horodatage, la coupe au temps l’explique", () => {
  const plain = `### Alice\n\nPremier point assez long pour tenir un tour de parole ici.\n\n### Bruno\n\nDeuxième point, toujours dans le même fil de discussion.\n`;
  const found = findCutByClock(plain, "12:30");
  assert.equal(found.ok, false);
  if (found.ok) return;
  assert.match(found.error, /Aucun horodatage/);
});
