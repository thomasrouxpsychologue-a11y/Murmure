/**
 * Runtime proof: ffmpeg pipes + in-memory stage + WAV plan ≤192 KiB.
 * npx tsx scripts/prove-webaudio-nostage-runtime.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLIENT_UPLOAD_BYTES,
  GATEWAY_MAX_BYTES,
} from "../src/lib/audio-limits";
import { normalizeToPcmWav16k } from "../src/lib/ffmpeg-normalize";
import {
  clearStagedAudio,
  readStagedAudio,
  stageAudioChunk,
} from "../src/lib/server-mp3-pipeline";
import { planWavChunks } from "../src/lib/wav-split";

const require = createRequire(import.meta.url);

function resolveFfmpeg(): string {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 5_000 });
    return "ffmpeg";
  } catch {
    const p = require("ffmpeg-static") as string;
    execFileSync(p, ["-version"], { stdio: "ignore", timeout: 5_000 });
    return p;
  }
}

async function main() {
  assert.equal(CLIENT_UPLOAD_BYTES, 192 * 1024);
  assert.equal(GATEWAY_MAX_BYTES, 512 * 1024);

  const ff = resolveFfmpeg();
  const dir = mkdtempSync(join(tmpdir(), "prove-wa-"));

  const make = (sec: number, out: string) =>
    execFileSync(
      ff,
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=440:duration=${sec}`,
        "-ac",
        "1",
        "-ar",
        "16000",
        out,
      ],
      { stdio: "ignore", timeout: 60_000 },
    );

  const convert = (inn: string, out: string, args: string[]) =>
    execFileSync(ff, ["-y", "-i", inn, ...args, out], {
      stdio: "ignore",
      timeout: 60_000,
    });

  let pipeOk = 0;
  for (const sec of [8, 45, 120]) {
    const wav = join(dir, `t${sec}.wav`);
    make(sec, wav);
    for (const [ext, args] of [
      ["mp3", ["-c:a", "libmp3lame", "-b:a", "128k"]],
      ["m4a", ["-c:a", "aac", "-b:a", "64k"]],
      ["flac", ["-c:a", "flac"]],
    ] as const) {
      const out = join(dir, `t${sec}.${ext}`);
      convert(wav, out, [...args]);
      const bytes = new Uint8Array(readFileSync(out));
      const norm = await normalizeToPcmWav16k(bytes, `audio.${ext}`);
      assert.ok(norm && norm.bytes.length > 44, `${ext} ${sec}s normalize`);
      // ~16 kHz mono 16-bit ≈ 32_000 B/s (+44). Reject empty/pipe-broken m4a.
      assert.ok(
        norm.bytes.length > sec * 20_000,
        `${ext} ${sec}s too small after normalize (${norm.bytes.length})`,
      );
      const plan = planWavChunks(norm.bytes, CLIENT_UPLOAD_BYTES, 2);
      for (const c of plan.chunks) {
        assert.ok(
          c.length <= CLIENT_UPLOAD_BYTES,
          `${ext} wav part ${c.length}`,
        );
        assert.ok(
          c.length + 4096 <= GATEWAY_MAX_BYTES,
          `${ext} framing ${c.length}`,
        );
      }
      pipeOk += 1;
      console.log(
        `ok pipe+plan ${ext}-${sec}s → ${plan.chunks.length} WAV ≤192KiB`,
      );
    }
    const wavBytes = new Uint8Array(readFileSync(wav));
    const plan = planWavChunks(wavBytes, CLIENT_UPLOAD_BYTES, 2);
    for (const c of plan.chunks) {
      assert.ok(c.length <= CLIENT_UPLOAD_BYTES);
      assert.ok(c.length + 4096 <= GATEWAY_MAX_BYTES);
    }
    pipeOk += 1;
    console.log(`ok wav-${sec}s → ${plan.chunks.length} parts`);
  }

  const sub = "proof_viewer_wa";
  const id = `wa_${Date.now().toString(36)}_abcdef12`;
  const a = new Uint8Array(1000);
  a[0] = 0xff;
  a[1] = 0xfb;
  const b = new Uint8Array(1000);
  b[0] = 0xff;
  b[1] = 0xfb;
  await stageAudioChunk({
    sub,
    uploadId: id,
    chunkIndex: 0,
    chunkTotal: 2,
    bytes: a,
    filename: "a.mp3",
  });
  await stageAudioChunk({
    sub,
    uploadId: id,
    chunkIndex: 1,
    chunkTotal: 2,
    bytes: b,
  });
  const got = await readStagedAudio(sub, id);
  assert.equal(got.bytes.length, 2000);
  await clearStagedAudio(sub, id);
  console.log("ok in-memory stage reassembly");

  let denied = false;
  try {
    await stageAudioChunk({
      sub,
      uploadId: `${id}_fat`,
      chunkIndex: 0,
      chunkTotal: 1,
      bytes: new Uint8Array(600 * 1024),
    });
  } catch {
    denied = true;
  }
  assert.ok(denied, "600 KiB part must be rejected");
  console.log("ok reject >512 KiB stage part");

  rmSync(dir, { recursive: true, force: true });
  console.log(`PROOF_OK webaudio-nostage pipeOk=${pipeOk}`);
  // PGlite / pool keep the event loop alive — exit explicitly for audit:phone.
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
