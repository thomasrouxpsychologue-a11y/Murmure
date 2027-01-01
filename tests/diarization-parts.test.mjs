import assert from "node:assert/strict";
import { test } from "node:test";
import {
  detectPartStarts,
  expandKeywordSegments,
  resultForParts,
  splitDiarization,
  startsFromEndMarker,
  startsFromMarkers,
} from "../apps/interlocuteurs/src/lib/diarization-parts.ts";


const twoSessions = {
  title: "Deux séances",
  createdAt: "2027-01-01T00:00:00.000Z",
  method: "demo",
  durationSec: 40,
  rawSegmentCount: 4,
  speakers: [
    { id: "s1", label: "Camille" },
    { id: "s2", label: "Patient" },
  ],
  segments: [
    { id: "a", speakerId: "s1", start: 0.2, end: 8, text: "Bonjour, on commence la séance et on reprend le travail de la semaine." },
    { id: "b", speakerId: "s2", start: 8.2, end: 16, text: "Oui, la dispute de mardi m’a beaucoup occupé." },
    {
      id: "c",
      speakerId: "s1",
      start: 16.2,
      end: 28,
      text: "On s’arrête là. Au revoir, à bientôt. Bonjour, on reprend aujourd’hui sur le sommeil.",
    },
    { id: "d", speakerId: "s2", start: 28.2, end: 36, text: "Les nuits sont plus calmes depuis jeudi." },
  ],
};

test("un au revoir puis un bonjour dans le même tour séparent deux parties", () => {
  const expanded = expandKeywordSegments(twoSessions.segments);
  assert.ok(expanded.length > twoSessions.segments.length);
  assert.match(expanded[2].text, /Au revoir/);
  assert.match(expanded[3].text, /^Bonjour/);
  const prepared = resultForParts(twoSessions);
  const starts = detectPartStarts(prepared.segments);
  assert.equal(starts.length, 1);
  const parts = splitDiarization(twoSessions);
  assert.equal(parts.length, 2);
  assert.match(parts[0].preview, /Au revo/);
  assert.doesNotMatch(parts[0].preview, /sommeil/);
  assert.match(parts[1].preview, /Bonjour, on reprend aujourd’hui sur le sommeil/);
  assert.ok(parts[1].startMs > parts[0].startMs);
  assert.equal(parts[0].endMs, parts[1].startMs);
});

test("un changement de noms ou de prénoms sépare deux parties", () => {
  const named = {
    title: "Deux rencontres",
    createdAt: "2027-01-01T00:00:00.000Z",
    method: "demo",
    durationSec: 48,
    rawSegmentCount: 6,
    speakers: [
      { id: "s1", label: "Camille" },
      { id: "s2", label: "Léa" },
      { id: "s3", label: "Nora" },
      { id: "s4", label: "Marc" },
    ],
    segments: [
      { id: "a", speakerId: "s1", start: 0.2, end: 8, text: "On reprend le travail de la semaine et la dispute de mardi soir." },
      { id: "b", speakerId: "s2", start: 8.2, end: 16, text: "J’ai beaucoup pensé au travail, et à la dispute de mardi." },
      { id: "c", speakerId: "s1", start: 16.2, end: 24, text: "On peut revenir sur ce qui s’est passé ensuite à la maison." },
      { id: "d", speakerId: "s3", start: 24.2, end: 32, text: "Passons au budget de l’équipe. Il reste douze mille euros." },
      { id: "e", speakerId: "s4", start: 32.2, end: 40, text: "On peut financer la formation, pas le mobilier du bureau." },
      { id: "f", speakerId: "s3", start: 40.2, end: 47, text: "Décision : formation oui, mobilier plus tard cette année." },
    ],
  };
  const starts = detectPartStarts(named.segments, named.speakers);
  assert.deepEqual(starts, [3]);
  const parts = splitDiarization(named);
  assert.equal(parts.length, 2);
  assert.match(parts[0].preview, /Camille|travail de la semaine|dispute/);
  assert.doesNotMatch(parts[0].preview, /budget/);
  assert.match(parts[1].preview, /budget/);
  assert.deepEqual(parts[0].speakerLabels, ["Camille", "Léa"]);
  assert.deepEqual(parts[1].speakerLabels, ["Nora", "Marc"]);
});

test("un marqueur de fin seul fait commencer la partie suivante au tour d’après", () => {
  const found = startsFromEndMarker(twoSessions, 1, []);
  assert.equal(found.ok, true);
  if (!found.ok) return;
  assert.deepEqual(found.starts, [2]);
  const last = startsFromEndMarker(twoSessions, 3, []);
  assert.equal(last.ok, false);
});

test("un marqueur de début et un marqueur de fin délimitent une partie", () => {
  const found = startsFromMarkers(twoSessions, 1, 2, []);
  assert.equal(found.ok, true);
  if (!found.ok) return;
  assert.deepEqual(found.starts, [1, 3]);
});

test("les marqueurs retirent une coupe déjà placée dans l’intervalle", () => {
  const found = startsFromMarkers(twoSessions, 1, 2, [2]);
  assert.equal(found.ok, true);
  if (!found.ok) return;
  assert.deepEqual(found.starts, [1, 3]);
});

test("une seule séance qui finit par au revoir reste une partie", () => {
  const one = {
    ...twoSessions,
    segments: [
      { id: "a", speakerId: "s1", start: 0.2, end: 8, text: "Bonjour, on commence la séance et on reprend le travail." },
      { id: "b", speakerId: "s2", start: 8.2, end: 16, text: "Oui, je suis prêt à parler de la semaine." },
      { id: "c", speakerId: "s1", start: 16.2, end: 22, text: "Merci. Au revoir, bonne journée." },
    ],
  };
  const parts = splitDiarization(one);
  assert.equal(parts.length, 1);
});
