/**
 * ~12–18 Mo Plaud-like MP3, opaque MIME, iPhone UA — slice must emit many progress ticks.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIENT_UPLOAD_BYTES } from "../src/lib/audio-limits";
import { prepareClientWhisperParts } from "../src/lib/client-audio-chunk";

function ffmpegBin(): string {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 5_000 });
  return "ffmpeg";
}

async function main() {
const ff = ffmpegBin();
const dir = mkdtempSync(join(tmpdir(), "prove-ios-hang-"));
try {
  const mp3 = join(dir, "plaud-seance.mp3");
  // ~10 min @ 128k ≈ 12–15 Mo (realistic long Plaud export).
  execFileSync(
    ff,
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:duration=600",
      "-ac",
      "1",
      "-ar",
      "44100",
      "-b:a",
      "128k",
      mp3,
    ],
    { stdio: "ignore", timeout: 120_000 },
  );
  const buf = readFileSync(mp3);
  const mb = buf.byteLength / (1024 * 1024);
  assert.ok(mb >= 8, `fixture too small: ${mb.toFixed(1)} Mo`);
  console.log(`fixture Plaud-like MP3 ${mb.toFixed(1)} Mo`);

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" },
  });

  const file = new File([buf], "2025-12-13-seance", {
    type: "application/octet-stream",
  });
  const ticks: number[] = [];
  const t0 = Date.now();
  const prepared = await prepareClientWhisperParts(file, file.name, {
    force: true,
    partBytes: CLIENT_UPLOAD_BYTES,
    onProgress: ({ index, total }) => {
      ticks.push(index);
      if (ticks.length <= 3 || index === total || index % 20 === 0) {
        console.log(`progress ${index}/${total}`);
      }
    },
  });
  const elapsed = Date.now() - t0;
  assert.equal(prepared.method, "server-mp3");
  assert.ok(prepared.parts.length >= 40, `parts=${prepared.parts.length}`);
  assert.ok(
    ticks.length >= prepared.parts.length,
    `missing progress ticks (${ticks.length} vs ${prepared.parts.length})`,
  );
  assert.ok(elapsed < 180_000, `slice loop too slow: ${elapsed}ms`);
  console.log(
    `ok ${prepared.parts.length} parts in ${(elapsed / 1000).toFixed(1)}s (${ticks.length} progress events)`,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});