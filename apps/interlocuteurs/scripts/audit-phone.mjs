/**
 * Full import-path audit — run before any Interlocuteurs publish.
 * npm run audit:phone
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const steps = ["smoke:session-auth", "audit:client", "audit:server", "prove:plaud-openai-formats"];

for (const script of steps) {
  console.log(`\n>>> ${script}`);
  const r = spawnSync("npm", ["run", script], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.status !== 0) {
    if (r.stderr) process.stderr.write(r.stderr);
    console.error(`AUDIT_FAIL ${script} exit ${r.status}`);
    process.exit(r.status || 1);
  }
}
console.log("\nAUDIT_OK interlocuteurs-phone-audit-2026-12-29f (session, no Web Audio, 413, formats, retries, OpenAI)");
