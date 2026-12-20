/**
 * INT-49 / INT-57: phase=run prepare errors → JSON 502 (never rethrow → HTML 500).
 * OpenAI work is phase=part (also JSON 502 on failure).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const route = readFileSync(join(root, "src/app/api/diarize-audio/route.ts"), "utf8");

assert.match(route, /diarize-audio phase=run prepare failed/);
assert.match(route, /diarize-audio phase=part failed/);
assert.match(route, /return jsonError\(friendly, 502, detail\)/);
assert.doesNotMatch(
  route,
  /await clearStagedAudio\(viewerSub, uploadId\);\s*throw err;/,
);

const chunks = readFileSync(join(root, "src/lib/diarize-chunks.ts"), "utf8");
assert.match(chunks, /json\.error \|\|\s*\n\s*json\.detail/);

const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");
assert.match(status, /interlocuteurs-phone-audit-2026-12-13l/);

console.log("ok INT-49/57 phase=run|part return JSON 502, chip …13l");
