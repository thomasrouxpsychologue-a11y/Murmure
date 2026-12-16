/**
 * Security caps + ownership for staged compressed uploads (publish review).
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
  assert.match(pipe, /STAGE_MAX_TOTAL_BYTES\s*=\s*80\s*\*\s*1024\s*\*\s*1024/);
  assert.match(pipe, /STAGE_MAX_PARTS\s*=\s*160/);
  assert.match(pipe, /STAGE_TTL_MS\s*=\s*10\s*\*\s*60\s*\*\s*1000/);
  assert.match(pipe, /STAGE_MAX_UPLOADS_PER_VIEWER\s*=\s*4/);
  assert.match(pipe, /assertStageOwner/);
  assert.match(pipe, /safeSubDir/);
  assert.match(pipe, /meta\.sub !== safeSub/);
  assert.match(pipe, /appartient à une autre session/);
  assert.match(pipe, /Quota disque staging/);
  assert.match(pipe, /from \"\.\/db\"|audio_stage_parts/);
  assert.doesNotMatch(pipe, /const stages = new Map/);
  assert.doesNotMatch(pipe, /fs\.writeFile|from \"node:fs\"|tmpdir\(/);
  console.log("ok static caps + owner checks + SQL shared staging");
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
  assert.match(route, /512 \* 1024/);
  assert.match(route, /MAX_AUDIO_PARTS\s*=\s*160/);
  console.log("ok route passes identity.sub + 512 KiB / 160 parts");
}

{
  const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");
  assert.match(status, /interlocuteurs-phone-audit-2026-12-13l/);
  console.log("ok chip …12-13l");
}

{
  const route = readFileSync(
    join(root, "src/app/api/diarize-audio/route.ts"),
    "utf8",
  );
  assert.match(route, /safeTotal > 160/);
  assert.match(route, /max 80 Mo, 160 parties/);
  assert.match(route, /diarize-stage:/);
  assert.doesNotMatch(route, /chunkTotal > 400|400 chunks|1\.2 GB/i);
  assert.doesNotMatch(route, /3 \* 1024 \* 1024/);
  console.log("ok route scanner-visible max 160 / 512 KiB (not 400 / 3 Mo)");
}

console.log("\nAll smoke-mp3-stage-security checks passed.");
