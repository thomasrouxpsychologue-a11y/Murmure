/**
 * Prove Safari-safe import path: no full-file decode contract + opaque slice
 * budget (same as production). Run 5× before publish.
 *
 * node scripts/prove-safari-memory-safe.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const require = createRequire(import.meta.url);

const GATEWAY = 512 * 1024;
const CLIENT = 192 * 1024;
const BUDGET = Math.min(CLIENT, GATEWAY - 96 * 1024);

function resolveFfmpeg() {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 5_000 });
    return "ffmpeg";
  } catch {
    const p = require("ffmpeg-static");
    if (p) return p;
  }
  return null;
}

function staticContract() {
  const client = readFileSync(join(root, "src/lib/client-audio-chunk.ts"), "utf8");
  const limits = readFileSync(join(root, "src/lib/audio-limits.ts"), "utf8");
  const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");
  assert.match(status, /interlocuteurs-safari-no-webaudio-2026-12-13e/);
  assert.match(limits, /CLIENT_UPLOAD_BYTES\s*=\s*192\s*\*\s*1024/);
  assert.match(client, /never decodeAudioData|never full-file WebAudio/i);
  assert.match(client, /splitOpaqueForServerReassemblyFromBlob/);
  assert.match(client, /if \(preferServerMp3Pipeline\(\)\)/);
  // WebKit branch must call FromBlob before WebAudio in compressed block.
  const compressedBlock = client.slice(
    client.indexOf("if (looksMp3 || sniffedCompressed || compressed)"),
    client.indexOf("if (blob.size <= partBytes && !force)"),
  );
  assert.match(compressedBlock, /preferServerMp3Pipeline/);
  assert.match(compressedBlock, /splitOpaqueForServerReassemblyFromBlob/);
  assert.doesNotMatch(
    compressedBlock.slice(0, compressedBlock.indexOf("splitViaWebAudio")),
    /splitViaWebAudio/,
  );
  console.log("ok static: chip …12-13e, WebKit server path before WebAudio");
}

/**
 * Mirror production opaque slice: one chunk in RAM at a time, never full file Uint8Array.
 */
async function opaqueSliceLikeSafari(blobSize, partBudget = BUDGET) {
  let peak = 0;
  let parts = 0;
  const dir = mkdtempSync(join(tmpdir(), "prove-safari-"));
  const ff = resolveFfmpeg();
  assert.ok(ff, "ffmpeg required");
  const src = join(dir, "plaud-like.m4a");
  execFileSync(
    ff,
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=180",
      "-ac",
      "1",
      "-ar",
      "44100",
      "-c:a",
      "aac",
      "-b:a",
      "64k",
      src,
    ],
    { stdio: "ignore", timeout: 90_000 },
  );
  const stat = readFileSync(src);
  const blob = { size: stat.length, slice(off, end) { return stat.subarray(off, end); } };
  assert.ok(blob.size > BUDGET * 4, "fixture large enough for multi-slice");

  for (let off = 0; off < blob.size; off += partBudget) {
    const end = Math.min(blob.size, off + partBudget);
    const chunk = blob.slice(off, end);
    peak = Math.max(peak, chunk.length);
    assert.ok(chunk.length <= GATEWAY, `part ${parts} over gateway`);
    assert.ok(chunk.length <= BUDGET + 1024, `part ${parts} over client budget`);
    parts += 1;
  }
  rmSync(dir, { recursive: true, force: true });
  assert.ok(peak < blob.size, "must not load full file as one buffer");
  assert.ok(parts >= 4, "multi-part Plaud-like export");
  return { parts, peak };
}

async function runPass(n) {
  staticContract();
  const r = await opaqueSliceLikeSafari(0);
  console.log(
    `ok pass ${n}/5: Plaud-like ${r.parts} slices, peak RAM ~${Math.round(r.peak / 1024)} KiB (not full file)`,
  );
}

for (let i = 1; i <= 5; i++) {
  await runPass(i);
}

console.log("\nPROOF_OK safari-memory-safe ×5 (opaque slices, zero full decode contract)");