/**
 * Security caps + ownership for staged MP3 uploads (publish review).
 * Run: node scripts/smoke-mp3-stage-security.mjs
 * Runtime ownership test: npx tsx scripts/smoke-mp3-stage-security-runtime.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

{
  const pipe = readFileSync(join(root, "src/lib/server-mp3-pipeline.ts"), "utf8");
  assert.match(pipe, /STAGE_MAX_TOTAL_BYTES\s*=\s*40\s*\*\s*1024\s*\*\s*1024/);
  assert.match(pipe, /STAGE_MAX_PARTS\s*=\s*40/);
  assert.match(pipe, /STAGE_TTL_MS\s*=\s*10\s*\*\s*60\s*\*\s*1000/);
  assert.match(pipe, /STAGE_MAX_UPLOADS_PER_VIEWER\s*=\s*2/);
  assert.match(pipe, /assertStageOwner/);
  assert.match(pipe, /safeSubDir/);
  assert.match(pipe, /meta\.sub !== sub/);
  assert.match(pipe, /appartient à une autre session/);
  assert.match(pipe, /Quota disque staging/);
  console.log("ok static caps + owner checks in source");
}

{
  const route = readFileSync(
    join(root, "src/app/api/diarize-audio/route.ts"),
    "utf8",
  );
  assert.match(route, /sub:\s*viewerSub/);
  assert.match(route, /clearStagedAudio\(viewerSub,\s*uploadId\)/);
  assert.match(route, /readStagedAudio\(viewerSub/);
  assert.match(route, /\? 403/);
  assert.match(route, /appartient à une autre session/);
  console.log("ok route passes identity.sub + 403 on foreign upload");
}

{
  const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");
  assert.match(status, /interlocuteurs-mobile-mp3-must-work-2026-12-06m/);
  console.log("ok chip …06m");
}

{
  const route = readFileSync(
    join(root, "src/app/api/diarize-audio/route.ts"),
    "utf8",
  );
  assert.match(route, /safeTotal > 40/);
  assert.match(route, /max 40 Mo, 40 parties/);
  assert.match(route, /diarize-stage:/);
  assert.doesNotMatch(route, /chunkTotal > 400|400 chunks|1\.2 GB/i);
  console.log("ok route scanner-visible max 40 (not 400)");
}

console.log("\nAll smoke-mp3-stage-security checks passed.");
