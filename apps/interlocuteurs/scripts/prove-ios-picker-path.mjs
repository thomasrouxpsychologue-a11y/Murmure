/**
 * INT-47: iOS-like picker path — opaque MIME, large Plaud, server-mp3 chunks.
 * npm run prove:ios-picker-path
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

const route = readFileSync(
  join(root, "src/app/api/diarize-audio/route.ts"),
  "utf8",
);
assert.match(route, /diarize-stage:\$\{identity\.sub\}`,\s*200/);
assert.match(
  route,
  /One Plaud can need up to STAGE_MAX_PARTS \(160\) stage POSTs/,
);

const chunks = readFileSync(join(root, "src/lib/diarize-chunks.ts"), "utf8");
assert.match(chunks, /originalName\?: string/);
assert.match(chunks, /originalName: opts\.originalName/);
assert.match(chunks, /morceau \$\{i \+ 1\}\/\$\{total\}/);

const client = readFileSync(join(root, "src/lib/client-audio-chunk.ts"), "utf8");
assert.match(client, /shouldWebkitOpaqueFastPath/);

const audio = readFileSync(join(root, "src/lib/audio-file.ts"), "utf8");
assert.match(audio, /attachSniffedMetaToPickedFile/);

const hook = readFileSync(join(root, "src/lib/use-diarize.ts"), "utf8");
assert.match(hook, /importPickedFile/);
assert.match(hook, /gatewayPrepared/);

const apiFetch = readFileSync(join(root, "src/lib/api-fetch.ts"), "utf8");
assert.match(apiFetch, /timeoutMs/);

const clientProg = readFileSync(join(root, "src/lib/client-audio-chunk.ts"), "utf8");
assert.match(clientProg, /ClientChunkProgress/);
assert.match(clientProg, /setTimeout\(resolve, 0\)/);

const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");
assert.match(status, /interlocuteurs-phone-audit-2026-12-13h/);

console.log("ok static INT-47 ios-picker path");

const r = spawnSync("npx", ["--yes", "tsx", "scripts/prove-ios-picker-path-runtime.ts"], {
  cwd: root,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
if (r.stdout) process.stdout.write(r.stdout);
if (r.stderr) process.stderr.write(r.stderr);
assert.equal(r.status, 0, `runtime failed: ${r.stderr || r.stdout}`);

console.log("prove:ios-picker-path OK");