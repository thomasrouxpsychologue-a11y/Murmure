/**
 * Full phone-path audit — run before any Interlocuteurs publish.
 * npm run audit:phone
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

const steps = [
  "smoke:session-auth",
  "smoke:safari-no-webaudio",
  "prove:safari-memory-safe",
  "smoke:anti413-hardcap",
  "prove:webaudio-nostage",
  "smoke:byte-chunk",
  "smoke:audio-formats",
  "smoke:mp3-must-work",
  "smoke:mp3-stage-security",
  "prove:shared-stage",
  "prove:stage-db",
  "prove:int57-prepare",
  "prove:ios-picker-path",
  "prove:ios-picker-hang",
  "prove:int49-run-json",
  "prove:plaud-openai-formats",
];

{
  const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");
  assert.match(status, /interlocuteurs-phone-audit-2026-12-13l/);
  const mobile = readFileSync(join(root, "src/components/DiarizeApp.tsx"), "utf8");
  assert.match(mobile, /lockOpenAi: isMobile/);
  assert.match(mobile, /isMobile \? openaiUp/);
  console.log("ok audit: chip …12-13l + mobile OpenAI-only lock");
}

for (const script of steps) {
  console.log(`\n>>> ${script}`);
  const r = spawnSync("npm", ["run", script], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    console.error(`AUDIT_FAIL ${script} exit ${r.status}`);
    process.exit(r.status || 1);
  }
}

console.log("\nAUDIT_OK phone path (session, Safari OOM, 413, formats, OpenAI)");