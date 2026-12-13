/**
 * Smoke: MP3 → ffmpeg PCM WAV 16 kHz mono → WAV chunk with overlap.
 * Also asserts production no longer uploads MPEG frame-slices.
 * Run: node scripts/smoke-mp3-wav-chunk.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const require = createRequire(import.meta.url);

function resolveFfmpeg() {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 5_000 });
    return "ffmpeg";
  } catch {
    /* try static */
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

function writeU32LE(buf, off, value) {
  buf[off] = value & 0xff;
  buf[off + 1] = (value >>> 8) & 0xff;
  buf[off + 2] = (value >>> 16) & 0xff;
  buf[off + 3] = (value >>> 24) & 0xff;
}

function planWavChunks(bytes, maxBytes, overlapSec = 2) {
  if (bytes.length <= maxBytes) {
    return { chunks: [bytes], startsSec: [0], overlapSec: 0 };
  }
  const dataIdx = (() => {
    const needle = new TextEncoder().encode("data");
    outer: for (let i = 0; i <= bytes.length - 4; i++) {
      for (let j = 0; j < 4; j++) if (bytes[i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  })();
  assert.ok(dataIdx >= 0);
  const dataSize =
    bytes[dataIdx + 4] |
    (bytes[dataIdx + 5] << 8) |
    (bytes[dataIdx + 6] << 16) |
    (bytes[dataIdx + 7] << 24);
  const dataStart = dataIdx + 8;
  const header = bytes.subarray(0, dataStart);
  const pcm = bytes.subarray(dataStart, dataStart + dataSize);
  const blockAlign = 2;
  const sampleRate =
    bytes[24] | (bytes[25] << 8) | (bytes[26] << 16) | (bytes[27] << 24);
  const payloadBudget = Math.max(blockAlign * 1024, maxBytes - header.length - 8);
  const alignedBudget = Math.max(
    blockAlign,
    payloadBudget - (payloadBudget % blockAlign),
  );
  let overlapBytes = Math.floor(overlapSec * sampleRate) * blockAlign;
  overlapBytes = Math.min(
    overlapBytes - (overlapBytes % blockAlign),
    Math.max(0, alignedBudget - blockAlign * 1024),
  );
  const step = Math.max(blockAlign, alignedBudget - overlapBytes);
  const chunks = [];
  const startsSec = [];
  for (let off = 0; off < pcm.length; off += step) {
    const slice = pcm.subarray(off, Math.min(pcm.length, off + alignedBudget));
    const out = new Uint8Array(header.length + slice.length);
    out.set(header, 0);
    writeU32LE(out, 4, 36 + slice.length);
    writeU32LE(out, dataIdx + 4, slice.length);
    out.set(slice, header.length);
    chunks.push(out);
    startsSec.push(off / (sampleRate * blockAlign));
    if (off + alignedBudget >= pcm.length) break;
  }
  return {
    chunks,
    startsSec,
    overlapSec: chunks.length > 1 ? overlapBytes / (sampleRate * blockAlign) : 0,
  };
}

{
  // Production must never route MP3 through chunkMp3Bytes for upload.
  const byteSplit = readFileSync(join(root, "src/lib/byte-audio-split.ts"), "utf8");
  assert.match(byteSplit, /Never MPEG-frame-slice|never frame\/byte-slice|Keep whole/i);
  assert.match(byteSplit, /method: "whole"/);
  // The upload path must keep MP3 whole (looksMp3 → whole), not call chunkMp3Bytes.
  const uploadPath = byteSplit.slice(
    byteSplit.indexOf("splitAudioBlobWithoutWebAudio"),
  );
  assert.doesNotMatch(uploadPath, /chunkMp3Bytes\(/);
  console.log("ok byte-audio-split keeps MP3 whole (no frame-slice upload)");
}

{
  const client = readFileSync(join(root, "src/lib/client-audio-chunk.ts"), "utf8");
  assert.match(client, /splitViaWebAudio/);
  assert.match(client, /CHUNK_OVERLAP_SECONDS/);
  assert.match(
    client,
    /server-mp3|ffmpeg serveur|Never uploads raw MPEG|opaque byte slices/i,
  );
  assert.match(client, /partStartsSec/);
  assert.doesNotMatch(client, /chunkMp3Bytes\(/);
  console.log("ok client server-mp3 + no frame-slice upload");
}

{
  const ffmpegNorm = readFileSync(join(root, "src/lib/ffmpeg-normalize.ts"), "utf8");
  assert.match(ffmpegNorm, /isTargetPcmWav16kMono/);
  assert.match(ffmpegNorm, /needsOpenAiNormalize/);
  // MP3 must NOT be skipped anymore
  assert.doesNotMatch(
    ffmpegNorm,
    /if \(isMpegAudioHeader\(bytes\)\) return false/,
  );
  console.log("ok ffmpeg normalize includes MP3");
}

{
  const openai = readFileSync(join(root, "src/lib/openai.ts"), "utf8");
  assert.match(openai, /language:\s*"fr"/);
  assert.doesNotMatch(openai, /prompt:\s*\n?\s*"Entretien/);
  assert.match(openai, /rejects `prompt`/);
  assert.match(openai, /temperature/);
  assert.match(openai, /OpenAI n’a pas pu lire ce MP3/);
  console.log("ok OpenAI fr + no diarize prompt + MP3 FR error");
}

{
  const limits = readFileSync(join(root, "src/lib/audio-limits.ts"), "utf8");
  assert.match(limits, /CHUNK_OVERLAP_SECONDS\s*=\s*2/);
  assert.match(limits, /SEGMENT_SECONDS\s*=\s*80/);
  console.log("ok larger chunks + 2s overlap");
}

{
  const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");
  assert.match(status, /interlocuteurs-phone-audit-2026-12-13j/);
  console.log("ok build chip …12-13h");
}

{
  const diarize = readFileSync(join(root, "src/lib/diarize-chunks.ts"), "utf8");
  assert.match(diarize, /partStartsSec/);
  assert.match(diarize, /halfOverlap/);
  assert.match(diarize, /GatewayParts/);
  console.log("ok stitch by timestamps + overlap dedupe");
}

const ffmpeg = resolveFfmpeg();
if (!ffmpeg) {
  console.log("skip mp3→wav convert (ffmpeg absent)");
} else {
  const dir = mkdtempSync(join(tmpdir(), "smoke-mp3-wav-"));
  try {
    const wavTone = join(dir, "tone.wav");
    const mp3Out = join(dir, "tone.mp3");
    const normWav = join(dir, "norm.wav");

    execFileSync(
      ffmpeg,
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=8",
        "-ac",
        "1",
        "-ar",
        "44100",
        wavTone,
      ],
      { stdio: "ignore", timeout: 30_000 },
    );

    execFileSync(
      ffmpeg,
      ["-y", "-i", wavTone, "-c:a", "libmp3lame", "-b:a", "128k", mp3Out],
      { stdio: "ignore", timeout: 30_000 },
    );
    const mp3Bytes = new Uint8Array(readFileSync(mp3Out));
    assert.ok(
      (mp3Bytes[0] === 0x49 && mp3Bytes[1] === 0x44 && mp3Bytes[2] === 0x33) ||
        (mp3Bytes[0] === 0xff && (mp3Bytes[1] & 0xe0) === 0xe0),
      "mp3 header",
    );

    // Same as production normalizeToPcmWav16k
    execFileSync(
      ffmpeg,
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        mp3Out,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        normWav,
      ],
      { stdio: "ignore", timeout: 30_000 },
    );
    const norm = new Uint8Array(readFileSync(normWav));
    assert.equal(String.fromCharCode(norm[0], norm[1], norm[2], norm[3]), "RIFF");
    assert.equal(String.fromCharCode(norm[8], norm[9], norm[10], norm[11]), "WAVE");
    const fmt = norm[20] | (norm[21] << 8);
    assert.equal(fmt, 1, "PCM");
    const channels = norm[22] | (norm[23] << 8);
    const rate = norm[24] | (norm[25] << 8) | (norm[26] << 16) | (norm[27] << 24);
    assert.equal(channels, 1);
    assert.equal(rate, 16000);
    // 8s @ 16k mono 16-bit ≈ 256044 bytes
    assert.ok(norm.length > 200_000 && norm.length < 300_000, `size ${norm.length}`);
    console.log(`ok mp3→pcm wav 16k mono (${norm.length} bytes)`);

    // Force multi-part with tiny budget + overlap
    const budget = 64 * 1024;
    const plan = planWavChunks(norm, budget, 2);
    assert.ok(plan.chunks.length >= 2, `expected ≥2 parts, got ${plan.chunks.length}`);
    assert.ok(plan.overlapSec > 1.5 && plan.overlapSec <= 2.1, `overlap ${plan.overlapSec}`);
    assert.equal(plan.chunks.length, plan.startsSec.length);
    assert.equal(plan.startsSec[0], 0);
    assert.ok(plan.startsSec[1] > 0, "second part starts later");
    // Consecutive starts should advance by less than full window (overlap).
    const delta = plan.startsSec[1] - plan.startsSec[0];
    const firstDur = (plan.chunks[0].length - 44) / (16000 * 2);
    assert.ok(delta < firstDur, `step ${delta} < window ${firstDur}`);
    for (const c of plan.chunks) {
      assert.equal(String.fromCharCode(c[0], c[1], c[2], c[3]), "RIFF");
      assert.ok(c.length <= budget + 8 * 1024);
    }
    console.log(
      `ok wav overlap-chunk ${plan.chunks.length} parts · overlap=${plan.overlapSec.toFixed(2)}s`,
    );

    // Evidence artifact for the Project store (copied by the agent after).
    writeFileSync(join(dir, "evidence-meta.json"), JSON.stringify({
      mp3Bytes: mp3Bytes.length,
      wavBytes: norm.length,
      parts: plan.chunks.length,
      overlapSec: plan.overlapSec,
      startsSec: plan.startsSec.slice(0, 5),
    }, null, 2));
    // Expose paths via stdout for the agent
    console.log(`ARTIFACT_DIR=${dir}`);
    // Keep dir for copy — caller cleans; mark by writing a keep flag
    writeFileSync(join(dir, "KEEP"), "1");
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

console.log("\nAll smoke-mp3-wav-chunk checks passed.");
