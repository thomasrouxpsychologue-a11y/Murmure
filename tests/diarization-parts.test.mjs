import assert from "node:assert/strict";
import { test } from "node:test";
import {
  detectPartStarts,
  expandKeywordSegments,
  resultForParts,
  splitDiarization,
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
