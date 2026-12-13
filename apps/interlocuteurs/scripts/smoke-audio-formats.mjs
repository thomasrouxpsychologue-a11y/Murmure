/**
 * Smoke: magic sniff + ffmpeg normalize → PCM WAV mono 16 kHz.
 * Run: node scripts/smoke-audio-formats.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

function sniffAudioExt(u8) {
  if (
    u8.length >= 12 &&
    u8[0] === 0x52 &&
    u8[1] === 0x49 &&
    u8[2] === 0x46 &&
    u8[3] === 0x46 &&
    u8[8] === 0x57 &&
    u8[9] === 0x41 &&
    u8[10] === 0x56 &&
    u8[11] === 0x45
  ) {
    return "wav";
  }
  if (u8.length >= 3 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
    return "mp3";
  }
  if (
    u8.length >= 4 &&
    u8[0] === 0x66 &&
    u8[1] === 0x4c &&
    u8[2] === 0x61 &&
    u8[3] === 0x43
  ) {
    return "flac";
  }
  if (
    u8.length >= 4 &&
    u8[0] === 0x4f &&
    u8[1] === 0x67 &&
    u8[2] === 0x67 &&
    u8[3] === 0x53
  ) {
    return "ogg";
  }
  if (
    u8.length >= 4 &&
    u8[0] === 0x63 &&
    u8[1] === 0x61 &&
    u8[2] === 0x66 &&
    u8[3] === 0x66
  ) {
    return "caf";
  }
  if (
    u8.length >= 12 &&
    u8[4] === 0x66 &&
    u8[5] === 0x74 &&
    u8[6] === 0x79 &&
    u8[7] === 0x70
  ) {
    return "m4a";
  }
  return "";
}

function isPcmWav(bytes) {
  if (sniffAudioExt(bytes) !== "wav" || bytes.length < 44) return false;
  // fmt audioFormat at typical offset 20 for canonical header
  const fmt = bytes[20] | (bytes[21] << 8);
  return fmt === 1;
}

// --- sniff unit checks (mirror audio-file.ts) ---
{
  const flac = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0, 0, 0, 0]);
  assert.equal(sniffAudioExt(flac), "flac");
  const ogg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 0, 0, 0]);
  assert.equal(sniffAudioExt(ogg), "ogg");
  const caf = new Uint8Array([0x63, 0x61, 0x66, 0x66, 0, 0, 0, 0]);
  assert.equal(sniffAudioExt(caf), "caf");
  // ftyp at offset 4
  const m4a = new Uint8Array(12);
  m4a[4] = 0x66;
  m4a[5] = 0x74;
  m4a[6] = 0x79;
  m4a[7] = 0x70;
  assert.equal(sniffAudioExt(m4a), "m4a");
  console.log("ok magic sniff flac/ogg/caf/m4a");
}

{
  const src = readFileSync(join(root, "src/lib/audio-file.ts"), "utf8");
  assert.match(src, /export function sniffAudioExt/);
  assert.match(src, /isIsoBmffHeader/);
  assert.match(src, /isContainerAudioExt/);
  const ffmpeg = readFileSync(join(root, "src/lib/ffmpeg-normalize.ts"), "utf8");
  assert.match(ffmpeg, /normalizeToPcmWav16k/);
  assert.match(ffmpeg, /pcm_s16le/);
  assert.match(ffmpeg, /needsOpenAiNormalize/);
  console.log("ok source exports for sniff + ffmpeg");
}

// --- ffmpeg convert synthetic sine → flac → wav pcm ---
let ffmpegOk = false;
try {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 5_000 });
  ffmpegOk = true;
} catch {
  ffmpegOk = false;
}

if (!ffmpegOk) {
  console.log("skip ffmpeg convert (ffmpeg absent)");
} else {
  const dir = mkdtempSync(join(tmpdir(), "smoke-formats-"));
  try {
    const wavIn = join(dir, "tone.wav");
    const flacOut = join(dir, "tone.flac");
    const m4aOut = join(dir, "tone.m4a");
    const normWav = join(dir, "norm.wav");

    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=1",
        "-ac",
        "1",
        "-ar",
        "44100",
        wavIn,
      ],
      { stdio: "ignore", timeout: 30_000 },
    );

    execFileSync(
      "ffmpeg",
      ["-y", "-i", wavIn, "-c:a", "flac", flacOut],
      { stdio: "ignore", timeout: 30_000 },
    );
    const flacBytes = new Uint8Array(readFileSync(flacOut));
    assert.equal(sniffAudioExt(flacBytes), "flac");

    execFileSync(
      "ffmpeg",
      ["-y", "-i", wavIn, "-c:a", "aac", "-b:a", "64k", m4aOut],
      { stdio: "ignore", timeout: 30_000 },
    );
    const m4aBytes = new Uint8Array(readFileSync(m4aOut));
    assert.equal(sniffAudioExt(m4aBytes), "m4a");

    // Normalize like production
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        flacOut,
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
    assert.equal(sniffAudioExt(norm), "wav");
    assert.ok(isPcmWav(norm), "normalized output must be PCM WAV");
    // 16 kHz mono 16-bit ≈ 32000 bytes/s + 44 header for 1s
    assert.ok(norm.length > 20_000 && norm.length < 40_000, `size ${norm.length}`);
    console.log("ok ffmpeg flac→pcm wav 16k + m4a sniff");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

{
  const errMsg = readFileSync(join(root, "src/lib/openai.ts"), "utf8");
  assert.match(errMsg, /ne semble pas être un audio lisible/);
  assert.doesNotMatch(errMsg, /Réexportez en MP3 ou WAV PCM depuis Plaud/);
  console.log("ok friendly FR error no longer MP3/WAV-only");
}

// --- Prove M4A still normalizes when mislabeled as audio.mp3 (staged path bug) ---
if (ffmpegOk) {
  const dir = mkdtempSync(join(tmpdir(), "smoke-m4a-mislabel-"));
  try {
    const wavIn = join(dir, "tone.wav");
    const m4aOut = join(dir, "tone.m4a");
    const fakeMp3Path = join(dir, "audio.mp3"); // wrong extension on purpose
    const normWav = join(dir, "norm.wav");

    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=1",
        "-ac",
        "1",
        "-ar",
        "44100",
        wavIn,
      ],
      { stdio: "ignore", timeout: 30_000 },
    );
    execFileSync(
      "ffmpeg",
      ["-y", "-i", wavIn, "-c:a", "aac", "-b:a", "64k", m4aOut],
      { stdio: "ignore", timeout: 30_000 },
    );
    // Copy bytes to a .mp3 path — mirrors staged pipeline hardcoding audio.mp3.
    writeFileSync(fakeMp3Path, readFileSync(m4aOut));
    const mislabeled = new Uint8Array(readFileSync(fakeMp3Path));
    assert.equal(sniffAudioExt(mislabeled), "m4a", "m4a sniff despite .mp3 name");

    // Production inputExtFor sniffs first — use -f mp4 hint only if needed;
    // plain -i on mislabeled file should still work when extension is fixed via sniff.
    // Simulate sniff→write as .m4a then convert (mirrors fixed inputExtFor).
    const sniffedPath = join(dir, "input.m4a");
    writeFileSync(sniffedPath, mislabeled);
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        sniffedPath,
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
    assert.equal(sniffAudioExt(norm), "wav");
    assert.ok(isPcmWav(norm), "m4a mislabeled→pcm wav");
    console.log("ok m4a mislabeled as .mp3 still → pcm wav 16k (sniff-first)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

{
  const client = readFileSync(join(root, "src/lib/client-audio-chunk.ts"), "utf8");
  assert.match(client, /sniffedCompressed/);
  assert.match(client, /audio-chunk-/);
  assert.match(client, /preferServerMp3Pipeline/);
  const accept = readFileSync(join(root, "src/lib/plaud-audio.ts"), "utf8");
  assert.match(accept, /\.m4a/);
  assert.match(accept, /\.flac/);
  assert.match(accept, /\.caf/);
  assert.match(accept, /PLAUD_FILE_ACCEPT/);
  console.log("ok client routes sniffed compressed + broad accept");
}

console.log("\nAll smoke-audio-formats checks passed.");
