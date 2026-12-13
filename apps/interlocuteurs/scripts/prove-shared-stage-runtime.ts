/**
 * INT-53: shared SQL staging survives across "instances" (no in-memory Map).
 * Run: npm run prove:shared-stage
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  clearStagedAudio,
  readStagedAudio,
  stageAudioChunk,
} from "../src/lib/server-mp3-pipeline";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

{
  const pipe = readFileSync(join(root, "src/lib/server-mp3-pipeline.ts"), "utf8");
  assert.match(pipe, /from \"\.\/db\"/);
  assert.match(pipe, /audio_stage_parts/);
  assert.doesNotMatch(pipe, /const stages = new Map/);
  assert.match(
    readFileSync(join(root, "cursor-app.json"), "utf8"),
    /\"database\"\s*:\s*\"postgres\"/,
  );
  console.log("ok SQL staging + cursor-app.json postgres");
}

async function main() {
  const sub = "viewer_int53_shared";
  const uploadId = `int53_${Date.now().toString(36)}_x`;
  const a = new Uint8Array([0xff, 0xfb, 0x10, 0x00]);
  const b = new Uint8Array([0x11, 0x22, 0x33, 0x44]);

  await stageAudioChunk({
    sub,
    uploadId,
    chunkIndex: 0,
    chunkTotal: 2,
    bytes: a,
    filename: "plaud.mp3",
    mime: "audio/mpeg",
  });
  // Second chunk as if another server instance handled the request —
  // only shared SQL makes this readable on phase=run.
  await stageAudioChunk({
    sub,
    uploadId,
    chunkIndex: 1,
    chunkTotal: 2,
    bytes: b,
  });

  const out = await readStagedAudio(sub, uploadId);
  assert.equal(out.bytes.length, 8);
  assert.deepEqual([...out.bytes], [...a, ...b]);
  assert.equal(out.filename, "plaud.mp3");
  assert.equal(out.chunkTotal, 2);

  await clearStagedAudio(sub, uploadId);
  let gone = false;
  try {
    await readStagedAudio(sub, uploadId);
  } catch (err) {
    gone =
      err instanceof Error &&
      /incomplet|expiré|Identifiant/i.test(err.message);
  }
  assert.ok(gone, "cleared upload must be gone");

  console.log("ok shared SQL stage → reassemble → clear");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
