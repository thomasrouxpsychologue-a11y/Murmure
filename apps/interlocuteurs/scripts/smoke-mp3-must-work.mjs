/**
 * Prove MP3 must-work path:
 * 1. MPEG frame-slice is NOT used for OpenAI upload (server-mp3 / whole only)
 * 2. ffmpeg decode MP3 → PCM WAV 16 kHz mono (OpenAI-uploadable)
 * 3. Server pipeline modules wired (stage + normalizeAndSplit)
 * 4. Optional: live OpenAI diarize when OPENAI_API_KEY is set
 *
 * Run: node scripts/smoke-mp3-must-work.mjs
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
  const client = readFileSync(join(root, "src/lib/client-audio-chunk.ts"), "utf8");
  assert.match(client, /server-mp3/);
  assert.match(client, /preferServerMp3Pipeline/);
  assert.match(client, /splitOpaqueForServerReassembly/);
  // Must not call chunkMp3Bytes from the upload prepare path.
  assert.doesNotMatch(client, /chunkMp3Bytes\(/);
  console.log("ok client: server-mp3 pipeline, no MPEG frame-slice upload");
}

{
  const chunks = readFileSync(join(root, "src/lib/diarize-chunks.ts"), "utf8");
  assert.match(chunks, /diarizeServerMp3Parts/);
  assert.match(chunks, /phase/);
  assert.match(chunks, /server-mp3/);
  console.log("ok diarize-chunks: staged MP3 upload");
}

{
  const route = readFileSync(
    join(root, "src/app/api/diarize-audio/route.ts"),
    "utf8",
  );
  assert.match(route, /phase === "stage"/);
  assert.match(route, /diarizeCompressedAudioBuffer/);
  assert.match(route, /stageAudioChunk/);
  assert.match(route, /viewerSub|identity\.sub/);
  assert.match(route, /clearStagedAudio\(viewerSub/);
  console.log("ok route: stage/run + viewer-bound staging");
}

{
  const pipe = readFileSync(
    join(root, "src/lib/server-mp3-pipeline.ts"),
    "utf8",
  );
  assert.match(pipe, /normalizeAndSplitForOpenAi/);
  assert.match(pipe, /normalizeToPcmWav16k/);
  assert.match(pipe, /planWavChunks/);
  assert.match(pipe, /STAGE_MAX_TOTAL_BYTES/);
  assert.match(pipe, /STAGE_MAX_PARTS\s*=\s*40/);
  assert.match(pipe, /STAGE_TTL_MS/);
  assert.match(pipe, /assertStageOwner/);
  assert.match(pipe, /STAGE_MAX_UPLOADS_PER_VIEWER/);
  assert.match(pipe, /sub:/);
  console.log("ok server-mp3-pipeline: caps + owner + ffmpeg → WAV");
}

{
  const ffmpegNorm = readFileSync(
    join(root, "src/lib/ffmpeg-normalize.ts"),
    "utf8",
  );
  assert.doesNotMatch(
    ffmpegNorm,
    /if \(isMpegAudioHeader\(bytes\)\) return false/,
  );
  assert.match(ffmpegNorm, /needsOpenAiNormalize/);
  console.log("ok needsOpenAiNormalize never skips MP3");
}

{
  const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");
  assert.match(status, /interlocuteurs-mobile-mp3-must-work-2026-12-06m/);
  console.log("ok build chip …06m");
}

{
  const snap = readFileSync(join(root, "src/lib/audio-file.ts"), "utf8");
  assert.match(snap, /snapshotPickedAudioFile/);
  assert.match(
    snap.slice(snap.indexOf("snapshotPickedAudioFile")),
    /sniffAudioExt/,
  );
  console.log("ok iOS empty MIME → sniff MP3 in snapshot");
}

const ffmpeg = resolveFfmpeg();
assert.ok(ffmpeg, "ffmpeg required for MP3 must-work proof");

const dir = mkdtempSync(join(tmpdir(), "smoke-mp3-must-work-"));
const evidence = {
  ffmpeg,
  mp3Path: "",
  wavPath: "",
  mp3Bytes: 0,
  wavBytes: 0,
  channels: 0,
  sampleRate: 0,
  openai: null,
};

try {
  // Stereo VBR-ish Plaud-like MP3 (libmp3lame quality 4 ≈ VBR)
  const wavTone = join(dir, "stereo-tone.wav");
  const mp3Out = join(dir, "plaud-like.mp3");
  const normWav = join(dir, "norm-16k-mono.wav");

  execFileSync(
    ffmpeg,
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=6",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=554:duration=6",
      "-filter_complex",
      "amerge=inputs=2",
      "-ac",
      "2",
      "-ar",
      "44100",
      wavTone,
    ],
    { stdio: "ignore", timeout: 30_000 },
  );

  execFileSync(
    ffmpeg,
    [
      "-y",
      "-i",
      wavTone,
      "-c:a",
      "libmp3lame",
      "-q:a",
      "4",
      mp3Out,
    ],
    { stdio: "ignore", timeout: 30_000 },
  );

  const mp3Bytes = readFileSync(mp3Out);
  assert.ok(
    (mp3Bytes[0] === 0x49 && mp3Bytes[1] === 0x44 && mp3Bytes[2] === 0x33) ||
      (mp3Bytes[0] === 0xff && (mp3Bytes[1] & 0xe0) === 0xe0),
    "mp3 header",
  );
  evidence.mp3Bytes = mp3Bytes.length;
  evidence.mp3Path = mp3Out;

  // Same argv as production normalizeToPcmWav16k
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
    { stdio: "pipe", timeout: 30_000 },
  );

  const norm = readFileSync(normWav);
  assert.equal(String.fromCharCode(norm[0], norm[1], norm[2], norm[3]), "RIFF");
  assert.equal(
    String.fromCharCode(norm[8], norm[9], norm[10], norm[11]),
    "WAVE",
  );
  const fmt = norm[20] | (norm[21] << 8);
  assert.equal(fmt, 1, "PCM format");
  const channels = norm[22] | (norm[23] << 8);
  const rate =
    norm[24] | (norm[25] << 8) | (norm[26] << 16) | (norm[27] << 24);
  assert.equal(channels, 1);
  assert.equal(rate, 16_000);
  // 6s @ 16k mono 16-bit ≈ 192044
  assert.ok(norm.length > 150_000 && norm.length < 250_000, `wav size ${norm.length}`);
  evidence.wavBytes = norm.length;
  evidence.channels = channels;
  evidence.sampleRate = rate;
  evidence.wavPath = normWav;
  console.log(
    `ok ffmpeg MP3→WAV 16k mono (${mp3Bytes.length} → ${norm.length} bytes)`,
  );

  // Opaque chunking math (server reassembly), not MPEG frames.
  const budget = 64 * 1024;
  const chunkCount = Math.ceil(mp3Bytes.length / budget);
  assert.ok(chunkCount >= 1);
  let reassembled = 0;
  for (let off = 0; off < mp3Bytes.length; off += budget) {
    reassembled += Math.min(budget, mp3Bytes.length - off);
  }
  assert.equal(reassembled, mp3Bytes.length);
  console.log(
    `ok opaque reassembly plan ${chunkCount} chunks (= full ${mp3Bytes.length} bytes)`,
  );

  // Optional OpenAI end-to-end
  const key = (process.env.OPENAI_API_KEY || "").trim().replace(/^["']+|["']+$/g, "");
  if (!key) {
    console.log("skip OpenAI diarize (OPENAI_API_KEY unset)");
  } else {
    // Build a tiny spoken-like fixture: longer tone is weak for ASR; use
    // ffmpeg sine is fine to prove upload acceptance — expect some text or
    // empty segments without format error.
    const boundary = `----Smoke${Date.now().toString(16)}`;
    const enc = new TextEncoder();
    const parts = [];
    const push = (s) => parts.push(enc.encode(s));
    push(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
    );
    parts.push(norm);
    push("\r\n");
    for (const [k, v] of Object.entries({
      model: "gpt-4o-transcribe-diarize",
      response_format: "diarized_json",
      chunking_strategy: "auto",
      language: "fr",
      temperature: "0",
    })) {
      push(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
      );
    }
    push(`--${boundary}--\r\n`);
    const body = Buffer.concat(parts.map((p) => Buffer.from(p)));

    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });
    const text = await res.text();
    evidence.openai = {
      status: res.status,
      bodyHead: text.slice(0, 400),
    };
    assert.ok(
      res.ok,
      `OpenAI rejected normalized WAV from MP3: ${res.status} ${text.slice(0, 280)}`,
    );
    const json = JSON.parse(text);
    assert.ok(
      typeof json.text === "string" || Array.isArray(json.segments),
      "diarized_json shape",
    );
    console.log(
      `ok OpenAI accepted MP3→WAV (${res.status}) text=${JSON.stringify((json.text || "").slice(0, 80))}`,
    );
  }

  writeFileSync(join(dir, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(`ARTIFACT_DIR=${dir}`);
  writeFileSync(join(dir, "KEEP"), "1");
} catch (err) {
  rmSync(dir, { recursive: true, force: true });
  throw err;
}

console.log("\nAll smoke-mp3-must-work checks passed.");
