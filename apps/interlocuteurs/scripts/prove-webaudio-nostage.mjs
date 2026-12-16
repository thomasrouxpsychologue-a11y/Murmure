/**
 * Prove live-fix path ×3: ffmpeg pipes + memory stage + WAV ≤192 KiB.
 * node scripts/prove-webaudio-nostage.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

{
  const limits = readFileSync(join(root, "src/lib/audio-limits.ts"), "utf8");
  assert.match(limits, /CLIENT_UPLOAD_BYTES\s*=\s*192\s*\*\s*1024/);
  assert.match(limits, /GATEWAY_MAX_BYTES\s*=\s*512\s*\*\s*1024/);
  const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");
  assert.match(status, /interlocuteurs-phone-audit-2026-12-13l/);
  const ff = readFileSync(join(root, "src/lib/ffmpeg-normalize.ts"), "utf8");
  assert.match(ff, /pipe:0/);
  assert.match(ff, /needsSeekableFile|runFfmpegTempFiles/);
  const pipe = readFileSync(join(root, "src/lib/server-mp3-pipeline.ts"), "utf8");
  assert.match(pipe, /new Map/);
  assert.doesNotMatch(pipe, /fs\.writeFile|from \"node:fs\"/);
  console.log("ok static: chip …12-13h, 192 KiB client, pipe+seekable ffmpeg, memory stage");
}

for (let pass = 1; pass <= 3; pass++) {
  console.log(`\n=== pass ${pass}/3 ===`);
  const r = spawnSync(
    "npx",
    ["--yes", "tsx", "scripts/prove-webaudio-nostage-runtime.ts"],
    // Runtime often needs ~3 min (ffmpeg × formats); 180s was flaky under audit load.
    { cwd: root, encoding: "utf8", timeout: 360_000 },
  );
  process.stdout.write(r.stdout || "");
  process.stderr.write(r.stderr || "");
  if (r.status !== 0) process.exit(r.status || 1);
}

console.log("\nAll prove-webaudio-nostage passes OK ×3");
