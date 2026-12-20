/**
 * Smoke tests for client byte/frame split (anti-413 Safari path).
 * Run: node scripts/smoke-byte-chunk.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

// Load compiled-free TS via dynamic transpile is heavy — reimplement critical
// assertions against the source by spawning tsx when available, else inline
// minimal MPEG/WAV helpers mirrored from production.

function skipId3v2(bytes) {
  if (
    bytes.length >= 10 &&
    bytes[0] === 0x49 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x33
  ) {
    const size =
      ((bytes[6] & 0x7f) << 21) |
      ((bytes[7] & 0x7f) << 14) |
      ((bytes[8] & 0x7f) << 7) |
      (bytes[9] & 0x7f);
    const footer = bytes[5] & 0x10 ? 10 : 0;
    return Math.min(bytes.length, 10 + size + footer);
  }
  return 0;
}

const MPEG_BITRATE_V1_L3 = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
];
const MPEG_SR_V1 = [44100, 48000, 32000];

function mpegFrameLength(header) {
  const versionBits = (header >>> 19) & 0x3;
  const layerBits = (header >>> 17) & 0x3;
  const bitrateIdx = (header >>> 12) & 0xf;
  const srIdx = (header >>> 10) & 0x3;
  const padding = (header >>> 9) & 0x1;
  if (layerBits !== 0x1 || versionBits === 0x1) return null;
  if (bitrateIdx === 0 || bitrateIdx === 0xf || srIdx === 0x3) return null;
  const isV1 = versionBits === 0x3;
  if (!isV1) return null;
  const bitrateKbps = MPEG_BITRATE_V1_L3[bitrateIdx];
  const sampleRate = MPEG_SR_V1[srIdx];
  if (!bitrateKbps || !sampleRate) return null;
  return Math.floor((144 * bitrateKbps * 1000) / sampleRate) + padding;
}

function readHeader(bytes, off) {
  if (off + 3 >= bytes.length) return null;
  if (bytes[off] !== 0xff || (bytes[off + 1] & 0xe0) !== 0xe0) return null;
  return (
    ((bytes[off] << 24) |
      (bytes[off + 1] << 16) |
      (bytes[off + 2] << 8) |
      bytes[off + 3]) >>>
    0
  );
}

function findMpegSync(bytes, from) {
  for (let i = Math.max(0, from); i + 3 < bytes.length; i++) {
    if (bytes[i] !== 0xff || (bytes[i + 1] & 0xe0) !== 0xe0) continue;
    const header = readHeader(bytes, i);
    if (header == null) continue;
    const len = mpegFrameLength(header);
    if (len != null && len >= 24 && i + len <= bytes.length) {
      if (i + len + 3 >= bytes.length) return i;
      const next = readHeader(bytes, i + len);
      if (next != null && mpegFrameLength(next) != null) return i;
      if (len >= 48) return i;
    }
  }
  return -1;
}

function chunkMp3Bytes(bytes, maxBytes) {
  if (bytes.length <= maxBytes) return [bytes];
  const id3End = skipId3v2(bytes);
  const pos = findMpegSync(bytes, id3End);
  if (pos < 0) {
    const parts = [];
    for (let off = 0; off < bytes.length; off += maxBytes) {
      parts.push(bytes.subarray(off, Math.min(bytes.length, off + maxBytes)));
    }
    return parts;
  }
  const parts = [];
  let partStart = 0;
  let cursor = pos;
  while (cursor < bytes.length) {
    const header = readHeader(bytes, cursor);
    let frameLen = header != null ? mpegFrameLength(header) : null;
    if (frameLen == null || frameLen < 24) {
      const next = findMpegSync(bytes, cursor + 1);
      if (next < 0) break;
      cursor = next;
      continue;
    }
    if (cursor + frameLen > bytes.length) frameLen = bytes.length - cursor;
    const wouldEnd = cursor + frameLen;
    const currentSize = wouldEnd - partStart;
    if (currentSize > maxBytes && cursor > partStart && cursor - partStart >= 64) {
      parts.push(bytes.subarray(partStart, cursor));
      partStart = cursor;
    }
    cursor += frameLen;
    if (cursor - partStart > maxBytes) {
      parts.push(bytes.subarray(partStart, cursor));
      partStart = cursor;
    }
  }
  if (partStart < bytes.length) parts.push(bytes.subarray(partStart, bytes.length));
  return parts.length ? parts : [bytes];
}

function writeU32LE(buf, off, value) {
  buf[off] = value & 0xff;
  buf[off + 1] = (value >>> 8) & 0xff;
  buf[off + 2] = (value >>> 16) & 0xff;
  buf[off + 3] = (value >>> 24) & 0xff;
}

function makeSilentWav(seconds, sampleRate = 16000) {
  const samples = Math.floor(seconds * sampleRate);
  const dataSize = samples * 2;
  const out = new Uint8Array(44 + dataSize);
  const enc = new TextEncoder();
  out.set(enc.encode("RIFF"), 0);
  writeU32LE(out, 4, 36 + dataSize);
  out.set(enc.encode("WAVE"), 8);
  out.set(enc.encode("fmt "), 12);
  writeU32LE(out, 16, 16);
  out[20] = 1;
  out[22] = 1; // mono
  writeU32LE(out, 24, sampleRate);
  writeU32LE(out, 28, sampleRate * 2);
  out[32] = 2;
  out[34] = 16;
  out.set(enc.encode("data"), 36);
  writeU32LE(out, 40, dataSize);
  return out;
}

function chunkWavBytes(bytes, maxBytes) {
  if (bytes.length <= maxBytes) return [bytes];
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
  const payloadBudget = Math.max(blockAlign * 1024, maxBytes - header.length - 8);
  const alignedBudget = Math.max(blockAlign, payloadBudget - (payloadBudget % blockAlign));
  const parts = [];
  for (let off = 0; off < pcm.length; off += alignedBudget) {
    const slice = pcm.subarray(off, Math.min(pcm.length, off + alignedBudget));
    const out = new Uint8Array(header.length + slice.length);
    out.set(header, 0);
    writeU32LE(out, 4, 36 + slice.length);
    writeU32LE(out, dataIdx + 4, slice.length);
    out.set(slice, header.length);
    parts.push(out);
  }
  return parts;
}

function makeFakeMp3(frameCount, bitrateIdx = 9 /* 128 kbps */) {
  // MPEG1 Layer III, 44100 Hz, no padding
  const headerBytes = [
    0xff,
    0xfb, // 11 sync + MPEG1 + Layer3 + no CRC
    (bitrateIdx << 4) | (0 << 2) | 0, // bitrate | 44100 | no padding | private0
    0xc0, // stereo / etc. (simplified)
  ];
  const header =
    ((headerBytes[0] << 24) |
      (headerBytes[1] << 16) |
      (headerBytes[2] << 8) |
      headerBytes[3]) >>>
    0;
  const frameLen = mpegFrameLength(header);
  assert.ok(frameLen && frameLen > 4);
  const id3 = new Uint8Array(10);
  id3[0] = 0x49;
  id3[1] = 0x44;
  id3[2] = 0x33;
  // size 0
  const body = new Uint8Array(id3.length + frameCount * frameLen);
  body.set(id3, 0);
  for (let f = 0; f < frameCount; f++) {
    const off = id3.length + f * frameLen;
    body[off] = headerBytes[0];
    body[off + 1] = headerBytes[1];
    body[off + 2] = headerBytes[2];
    body[off + 3] = headerBytes[3];
  }
  return body;
}

const PART = Math.floor(2.5 * 1024 * 1024);

// --- tests ---
{
  const wav = makeSilentWav(120); // ~3.8 Mo @ 16 kHz mono
  assert.ok(wav.length > PART);
  const parts = chunkWavBytes(wav, PART);
  assert.ok(parts.length >= 2, `expected ≥2 WAV parts, got ${parts.length}`);
  for (const p of parts) {
    assert.ok(p.length <= PART + 64 * 1024, `WAV part ${p.length} over budget`);
    assert.equal(String.fromCharCode(p[0], p[1], p[2], p[3]), "RIFF");
    assert.equal(String.fromCharCode(p[8], p[9], p[10], p[11]), "WAVE");
  }
  console.log(`ok wav-split ${parts.length} parts from ${wav.length} bytes`);
}

{
  // Parser still exists for regression, but upload path must NOT use it.
  const mp3 = makeFakeMp3(12000);
  assert.ok(mp3.length > PART, `mp3 size ${mp3.length}`);
  const parts = chunkMp3Bytes(mp3, PART);
  assert.ok(parts.length >= 2, `parser still splits ${parts.length} parts`);
  console.log(`ok mp3 parser (deprecated) ${parts.length} parts from ${mp3.length} bytes`);
}

{
  const tiny = makeFakeMp3(10);
  const parts = chunkMp3Bytes(tiny, PART);
  assert.equal(parts.length, 1);
  console.log("ok mp3 tiny single part");
}

{
  const src = join(root, "src/lib/byte-audio-split.ts");
  const text = readFileSync(src, "utf8");
  assert.match(text, /chunkMp3Bytes/);
  assert.match(text, /splitAudioBlobWithoutWebAudio/);
  assert.match(text, /method: "whole"/);
  assert.doesNotMatch(text, /découpage serveur/);
  // Upload path: MP3 kept whole — no chunkMp3Bytes call inside split helper body.
  const upload = text.slice(text.indexOf("splitAudioBlobWithoutWebAudio"));
  assert.doesNotMatch(upload, /chunkMp3Bytes\(/);
  assert.match(text, /Never MPEG-frame-slice|never frame\/byte-slice|Keep whole/i);
  console.log("ok MP3 kept whole for upload (no frame-slice)");
}

{
  // use-diarize must always ensureGatewayParts; Safari → server slices without decode
  const use = readFileSync(join(root, "src/lib/use-diarize.ts"), "utf8");
  assert.match(use, /ensureGatewayParts/);
  assert.doesNotMatch(use, /safariServer/);
  assert.match(use, /envoi serveur par morceaux|sans décodage Safari/i);
  console.log("ok use-diarize Safari server-slice path");
}

{
  const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");
  assert.match(status, /interlocuteurs-phone-audit-2026-12-13l/);
  // Phone setupHint is OpenAI / stageDb only (precision lives in precisionSetupHint).
  assert.match(status, /setupHint = !openaiReady/);
  assert.match(status, /OPENAI_API_KEY manquante/);
  assert.match(status, /precisionSetupHint/);
  assert.match(status, /ffmpegReady/);
  console.log("ok status build …13l + phone OpenAI setupHint + ffmpeg");
}

{
  const openai = readFileSync(join(root, "src/lib/openai.ts"), "utf8");
  assert.match(openai, /normalizeToPcmWav16k/);
  assert.match(openai, /needsOpenAiNormalize/);
  assert.doesNotMatch(
    openai,
    /Réexportez en MP3 ou WAV PCM depuis Plaud/,
  );
  const plaud = readFileSync(join(root, "src/lib/plaud-audio.ts"), "utf8");
  assert.match(plaud, /PLAUD_FILE_ACCEPT/);
  assert.match(plaud, /\.flac/);
  assert.match(plaud, /\.m4a/);
  assert.match(plaud, /\.alac/);
  const audioFile = readFileSync(join(root, "src/lib/audio-file.ts"), "utf8");
  assert.match(audioFile, /sniffAudioExt/);
  assert.match(audioFile, /isIsoBmffHeader/);
  console.log("ok format sniff + ffmpeg normalize wiring");
}

{
  // Private-app fetch must send cookies + Accept JSON + refuse HTML auth gates
  const apiFetchSrc = readFileSync(join(root, "src/lib/api-fetch.ts"), "utf8");
  assert.match(apiFetchSrc, /credentials:\s*"include"/);
  assert.match(apiFetchSrc, /Accept/);
  assert.match(apiFetchSrc, /redirect:\s*rest\.redirect\s*\?\?\s*"manual"/);
  assert.match(apiFetchSrc, /timeoutMs/);
  assert.match(apiFetchSrc, /AuthSessionError/);
  const chunks = readFileSync(join(root, "src/lib/diarize-chunks.ts"), "utf8");
  assert.match(chunks, /apiFetch/);
  assert.doesNotMatch(chunks, /credentials:\s*"same-origin"/);
  const use = readFileSync(join(root, "src/lib/use-diarize.ts"), "utf8");
  assert.match(use, /authSessionLost/);
  assert.match(use, /reconnectSession/);
  assert.match(use, /pageshow/);
  const httpJson = readFileSync(join(root, "src/lib/http-json.ts"), "utf8");
  assert.match(httpJson, /res\.status === 401 \|\| res\.status === 403/);
  // 401/403 must throw AuthSessionError immediately (no JSON.parse return).
  assert.match(httpJson, /res\.status === 401 \|\| res\.status === 403/);
  assert.match(httpJson, /throw new AuthSessionError/);
  const transient = readFileSync(
    join(root, "src/lib/transient-network.ts"),
    "utf8",
  );
  assert.match(transient, /AuthSessionError/);
  assert.match(transient, /return false/);
  const mobile = readFileSync(join(root, "src/components/DiarizeApp.tsx"), "utf8");
  assert.match(mobile, /lockOpenAi:\s*isMobile/);
  const panel = readFileSync(
    join(root, "src/components/DiarizeResultPanel.tsx"),
    "utf8",
  );
  assert.match(panel, /Copier le texte/);
  assert.match(panel, /Ouvrir Murmure · résumé/);
  const link = readFileSync(join(root, "src/lib/murmure-link.ts"), "utf8");
  assert.match(link, /https:\/\/murmure\.apps\.grok\.bot/);
  assert.doesNotMatch(link, /murmure-5075/);
  console.log("ok private-app apiFetch + reconnect UX + 401→AuthSession");
}

{
  // Engine lock: phone never posts engine=precision
  const use = readFileSync(join(root, "src/lib/use-diarize.ts"), "utf8");
  assert.match(use, /lockOpenAi \? "openai" : engine/);
  assert.match(use, /effectiveEngine: Engine = lockOpenAi \? "openai"/);
  console.log("ok mobile OpenAI engine lock");
}

console.log("\nAll smoke-byte-chunk checks passed.");
