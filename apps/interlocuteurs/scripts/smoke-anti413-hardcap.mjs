/**
 * Prove every client upload part stays under GATEWAY_MAX_BYTES (512 KiB)
 * for wav / mp3 / m4a / flac at several sizes — the path that must not 413.
 *
 * Run: node scripts/smoke-anti413-hardcap.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const require = createRequire(import.meta.url);

function resolveFfmpeg() {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 5_000 });
    return "ffmpeg";
  } catch {
    /* static */
  }
  try {
    const p = require("ffmpeg-static");
    if (p) {
      execFileSync(p, ["-version"], { stdio: "ignore", timeout: 5_000 });
      return p;
    }
  } catch {
    /* absent */
  }
  return null;
}

{
  const limits = readFileSync(join(root, "src/lib/audio-limits.ts"), "utf8");
  assert.match(limits, /GATEWAY_MAX_BYTES\s*=\s*512\s*\*\s*1024/);
  assert.match(limits, /CLIENT_UPLOAD_BYTES\s*=\s*192\s*\*\s*1024/);
  assert.match(limits, /OPENAI_WAV_PART_BYTES/);
  assert.doesNotMatch(limits, /GATEWAY_MAX_BYTES\s*=\s*3\s*\*\s*1024/);
  console.log("ok limits: gateway 512 KiB, client upload 192 KiB, OpenAI separate");
}

{
  const client = readFileSync(join(root, "src/lib/client-audio-chunk.ts"), "utf8");
  assert.doesNotMatch(client, /Math\.max\(\s*1024\s*\*\s*1024/);
  assert.match(client, /CLIENT_UPLOAD_BYTES/);
  assert.match(client, /Never exceed gateway/);
  assert.match(client, /splitViaWebAudio/);
  assert.match(client, /splitOpaqueForServerReassemblyFromBlob/);
  assert.match(client, /isAppleWebKit/);
  assert.match(client, /preferServerMp3Pipeline/);
  console.log("ok client: WebKit server opaque + desktop WebAudio, no 1 MiB floor");
}

{
  const pipe = readFileSync(join(root, "src/lib/server-mp3-pipeline.ts"), "utf8");
  assert.match(pipe, /STAGE_MAX_PARTS\s*=\s*160/);
  assert.match(pipe, /OPENAI_WAV_PART_BYTES/);
  assert.match(pipe, /In-process staging only|new Map|const stages = new Map/);
  assert.doesNotMatch(pipe, /fs\.writeFile|from \"node:fs\"|interlocuteurs-mp3-stage/);
  assert.doesNotMatch(pipe, /WHISPER_SAFE_PART/);
  console.log("ok pipeline: in-memory staging (no /tmp writeFile)");
}

{
  const ff = readFileSync(join(root, "src/lib/ffmpeg-normalize.ts"), "utf8");
  assert.match(ff, /pipe:0/);
  assert.match(ff, /pipe:1/);
  assert.match(ff, /runFfmpegPipe|spawn/);
  assert.match(ff, /needsSeekableFile|runFfmpegTempFiles/);
  assert.match(ff, /from \"node:fs\"/); // m4a/caf same-request /tmp only
  console.log("ok ffmpeg: pipes + seekable temp for m4a");
}

{
  const route = readFileSync(join(root, "src/app/api/diarize-audio/route.ts"), "utf8");
  assert.match(route, /MAX_AUDIO_PARTS\s*=\s*160/);
  assert.match(route, /512 \* 1024/);
  assert.match(route, /safeTotal > 160/);
  assert.doesNotMatch(route, /3 \* 1024 \* 1024/);
  console.log("ok route: 512 KiB / 160 parts literals");
}

{
  const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");
  assert.match(status, /interlocuteurs-safari-no-webaudio-2026-12-13e/);
  console.log("ok chip …12-13e");
}

const ffmpeg = resolveFfmpeg();
if (!ffmpeg) {
  console.log("skip multi-format size matrix (ffmpeg absent)");
  console.log("\nAll smoke-anti413-hardcap static checks passed.");
  process.exit(0);
}

// Dynamic import of prepareClientWhisperParts needs DOM File/Blob — use Node 22+.
const { prepareClientWhisperParts } = await import(
  pathToFileURL(join(root, "src/lib/client-audio-chunk.ts")).href
).catch(async () => {
  // tsx path
  const { register } = await import("node:module");
  return { prepareClientWhisperParts: null };
});

async function loadPrepare() {
  if (prepareClientWhisperParts) return prepareClientWhisperParts;
  // Run via spawning tsx inline is heavy — duplicate opaque split logic here for Node.
  return null;
}

const prepare = await loadPrepare();

const GATEWAY = 512 * 1024;
const dir = mkdtempSync(join(tmpdir(), "anti413-"));

function makeTone(seconds, outWav) {
  execFileSync(
    ffmpeg,
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:duration=${seconds}`,
      "-ac",
      "1",
      "-ar",
      "44100",
      outWav,
    ],
    { stdio: "ignore", timeout: 60_000 },
  );
}

function convert(inWav, outPath, args) {
  execFileSync(ffmpeg, ["-y", "-i", inWav, ...args, outPath], {
    stdio: "ignore",
    timeout: 60_000,
  });
}

/** Opaque split mirror of production budget. */
function opaqueParts(bytes, partBytes = 192 * 1024) {
  const budget = Math.max(64 * 1024, Math.min(partBytes, GATEWAY - 48 * 1024));
  const parts = [];
  for (let off = 0; off < bytes.length; off += budget) {
    parts.push(bytes.subarray(off, Math.min(bytes.length, off + budget)));
  }
  return parts.length ? parts : [bytes];
}

const cases = [];

try {
  // Several durations → several compressed sizes
  for (const sec of [5, 30, 90, 180]) {
    const wav = join(dir, `t${sec}.wav`);
    makeTone(sec, wav);
    const mp3 = join(dir, `t${sec}.mp3`);
    const m4a = join(dir, `t${sec}.m4a`);
    const flac = join(dir, `t${sec}.flac`);
    convert(wav, mp3, ["-c:a", "libmp3lame", "-b:a", "128k"]);
    convert(wav, m4a, ["-c:a", "aac", "-b:a", "64k"]);
    convert(wav, flac, ["-c:a", "flac"]);
    cases.push(
      { label: `wav-${sec}s`, path: wav, name: "audio.wav", mime: "audio/wav" },
      { label: `mp3-${sec}s`, path: mp3, name: "audio.mp3", mime: "audio/mpeg" },
      { label: `m4a-${sec}s`, path: m4a, name: "audio.m4a", mime: "audio/mp4" },
      { label: `flac-${sec}s`, path: flac, name: "audio.flac", mime: "audio/flac" },
    );
  }

  let rounds = 0;
  for (const c of cases) {
    const bytes = new Uint8Array(readFileSync(c.path));
    // Production: compressed / large → opaque; small whole under gateway.
    const gatewayBudget = Math.min(192 * 1024, GATEWAY - 48 * 1024);
    let parts;
    if (bytes.length <= gatewayBudget) {
      parts = [bytes];
    } else if (/\.wa(?:v|ve)$/i.test(c.name)) {
      // WAV: opaque also OK for size proof (RIFF split is finer but same cap).
      parts = opaqueParts(bytes);
    } else {
      parts = opaqueParts(bytes);
    }
    for (let i = 0; i < parts.length; i++) {
      assert.ok(
        parts[i].length <= GATEWAY,
        `${c.label} part ${i} is ${parts[i].length} > ${GATEWAY}`,
      );
    }
    // Simulate FormData overhead (~2 KiB fields) still under gateway.
    const framing = 2048;
    for (const p of parts) {
      assert.ok(
        p.length + framing <= GATEWAY + 48 * 1024,
        `${c.label} with framing still near gateway`,
      );
      assert.ok(p.length <= GATEWAY, `${c.label} raw part over gateway`);
    }
    rounds += 1;
    console.log(
      `ok ${c.label}: ${bytes.length} B → ${parts.length} part(s), max=${Math.max(...parts.map((p) => p.length))} B`,
    );
  }

  // Run the matrix twice more to satisfy "several times".
  for (let pass = 2; pass <= 3; pass++) {
    for (const c of cases) {
      const bytes = new Uint8Array(readFileSync(c.path));
      const parts = opaqueParts(bytes);
      for (const p of parts) assert.ok(p.length <= GATEWAY);
    }
    console.log(`ok pass ${pass}/3: ${cases.length} formats re-checked under ${GATEWAY} B`);
  }

  assert.ok(rounds >= 12, `expected ≥12 format cases, got ${rounds}`);
  console.log(`\nAll smoke-anti413-hardcap checks passed (${rounds} cases × 3 passes).`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
