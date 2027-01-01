import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import {
  encodePcmWav,
  sha256Hex,
  sliceWav,
  splitAudioBySeance,
  wavDurationSeconds,
} from "../src/lib/seance-audio.ts";

function toneWav(seconds, sampleRate = 8000) {
  const frames = seconds * sampleRate;
  const samples = new Int16Array(frames);
  for (let i = 0; i < frames; i += 1) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000);
  }
  return encodePcmWav({ samples, sampleRate, channels: 1 });
}

const previous = process.env.MURMURE_SEANCE_AUDIO;
const dir = mkdtempSync(path.join(os.tmpdir(), "murmure-seance-"));

before(() => {
  process.env.MURMURE_SEANCE_AUDIO = dir;
});

after(() => {
  if (previous === undefined) delete process.env.MURMURE_SEANCE_AUDIO;
  else process.env.MURMURE_SEANCE_AUDIO = previous;
  rmSync(dir, { recursive: true, force: true });
});

test("coupe un WAV en morceaux de séance sans toucher l’original", () => {
  const original = toneWav(4);
  const beforeHash = sha256Hex(original);
  const split = splitAudioBySeance({
    fileName: "seance.wav",
    original,
    seances: [
      { start: 0, end: 1.5 },
      { start: 1.5, end: 4 },
    ],
  });
  assert.equal(split.original.unchanged, true);
  assert.equal(split.original.sha256, beforeHash);
  assert.equal(split.seances.length, 2);

  const stored = readFileSync(path.join(dir, split.id, split.original.fileName));
  assert.equal(sha256Hex(stored), beforeHash);
  assert.equal(stored.equals(original), true);

  const first = readFileSync(path.join(dir, split.id, "seance-1.wav"));
  const second = readFileSync(path.join(dir, split.id, "seance-2.wav"));
  assert.ok(Math.abs(wavDurationSeconds(first) - 1.5) < 0.02);
  assert.ok(Math.abs(wavDurationSeconds(second) - 2.5) < 0.02);
  assert.notEqual(sha256Hex(first), beforeHash);
  assert.equal(first.equals(original), false);
});

test("refuse un découpage sans séance", () => {
  assert.throws(
    () =>
      splitAudioBySeance({
        fileName: "seance.wav",
        original: toneWav(1),
        seances: [],
      }),
    /séance/,
  );
});

test("extrait seulement l’intervalle demandé", () => {
  const original = toneWav(2);
  const piece = sliceWav(original, 0.5, 1);
  assert.ok(Math.abs(wavDurationSeconds(piece) - 0.5) < 0.02);
});
