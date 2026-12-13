/**
 * Simulate iPhone UA + opaque MIME large MP3 → many server-mp3 parts; stage rate budget.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIENT_UPLOAD_BYTES } from "../src/lib/audio-limits";
import { prepareClientWhisperParts } from "../src/lib/client-audio-chunk";
import { rateLimit } from "../src/lib/openai";

function ffmpegBin(): string {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 5_000 });
  return "ffmpeg";
}

async function main() {
const ff = ffmpegBin();
const dir = mkdtempSync(join(tmpdir(), "prove-ios-picker-"));
try {
  const mp3 = join(dir, "plaud-note.mp3");
  // ~10 min tone → >60 opaque parts at 192 KiB (stage rate repro).
  execFileSync(
    ff,
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=780",
      "-ac",
      "1",
      "-ar",
      "44100",
      "-b:a",
      "128k",
      mp3,
    ],
    { stdio: "ignore", timeout: 180_000 },
  );
  const buf = readFileSync(mp3);
  assert.ok(buf.byteLength > 8 * 1024 * 1024, "fixture large enough");

  const prevNav = (globalThis as { navigator?: Navigator }).navigator;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" },
  });

  const blob = new Blob([buf], { type: "application/octet-stream" });
  const file = new File([blob], "Enregistrement Plaud", {
    type: "application/octet-stream",
  });

  const prepared = await prepareClientWhisperParts(file, file.name, {
    force: true,
    partBytes: CLIENT_UPLOAD_BYTES,
  });
  assert.equal(prepared.method, "server-mp3");
  assert.ok(prepared.parts.length >= 40, `parts=${prepared.parts.length}`);
  for (const p of prepared.parts) {
    assert.ok(p.size <= 512 * 1024, `part too big: ${p.size}`);
  }
  console.log(
    `ok iPhone-like opaque MP3 → ${prepared.parts.length} server-mp3 parts (max ${Math.max(...prepared.parts.map((p) => p.size))} bytes)`,
  );

  const subOld = `user:test-ios-old-${Date.now()}`;
  let allowedOld = 0;
  for (let i = 0; i < prepared.parts.length; i++) {
    if (rateLimit(`diarize-stage:${subOld}`, 60)) allowedOld += 1;
  }
  assert.ok(
    allowedOld < prepared.parts.length,
    `old 60/min cap must block before end (got ${allowedOld}/${prepared.parts.length})`,
  );
  const sub = `user:test-ios-picker-${Date.now()}`;
  let allowed = 0;
  for (let i = 0; i < prepared.parts.length; i++) {
    if (rateLimit(`diarize-stage:${sub}`, 200)) allowed += 1;
  }
  assert.equal(allowed, prepared.parts.length, "stage rate 200 must allow full upload");
  console.log(
    `ok stage rate 60 blocks at ${allowedOld}, 200 accepts ${allowed} parts`,
  );

  if (prevNav) {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: prevNav,
    });
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});