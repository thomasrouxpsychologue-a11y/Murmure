// Fail the build when the bundled ffmpeg binary is missing, so a deploy
// without audio conversion never goes live.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";

if (process.platform !== "linux") process.exit(0);
const bin = join("node_modules", "@ffmpeg-installer", `linux-${process.arch}`, "ffmpeg");
if (!existsSync(bin)) {
  console.error(`ffmpeg: ${bin} is missing; install dependencies with optional packages enabled.`);
  process.exit(1);
}
try {
  chmodSync(bin, 0o755);
} catch {
  /* read-only install */
}
execFileSync(bin, ["-version"], { stdio: "ignore", timeout: 20_000 });
console.log("ffmpeg: bundled binary ready");
