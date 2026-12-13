/**
 * Realistic Plaud-sized opaque slice + progress (INT-47 hang repro).
 * npm run prove:ios-picker-hang
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

const r = spawnSync(
  "npx",
  ["--yes", "tsx", "scripts/prove-ios-picker-hang-runtime.ts"],
  { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
);
if (r.stdout) process.stdout.write(r.stdout);
if (r.stderr) process.stderr.write(r.stderr);
assert.equal(r.status, 0, r.stderr || r.stdout);
console.log("prove:ios-picker-hang OK");