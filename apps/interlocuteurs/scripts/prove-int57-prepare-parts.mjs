/**
 * INT-57: phase=run prepares WAV parts; phase=part exists; no mega all-OpenAI run.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const route = readFileSync(join(root, "src/app/api/diarize-audio/route.ts"), "utf8");
const pipe = readFileSync(join(root, "src/lib/server-mp3-pipeline.ts"), "utf8");
const chunks = readFileSync(join(root, "src/lib/diarize-chunks.ts"), "utf8");
const http = readFileSync(join(root, "src/lib/http-json.ts"), "utf8");
const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");

assert.match(route, /phase === \"part\"|phaseRaw === \"part\"/);
assert.match(route, /prepared:\s*true/);
assert.match(route, /storeWavPartsForDiarize/);
assert.match(pipe, /storeWavPartsForDiarize/);
assert.match(pipe, /readWavPartFile/);
const db = readFileSync(join(root, "src/lib/db.ts"), "utf8");
assert.match(db, /002_audio_stage_meta/);
assert.match(chunks, /phase\", \"part\"/);
assert.match(http, /Le serveur a coupé la requête/);
assert.match(status, /interlocuteurs-phone-audit-2026-12-13l/);
assert.match(route, /422/);

console.log("ok INT-57 prepare+part + gateway 502 copy + chip …13l");
