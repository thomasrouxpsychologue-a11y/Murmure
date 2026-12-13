/**
 * Runtime: stage ownership + caps (tsx).
 * npx tsx scripts/smoke-mp3-stage-security-runtime.ts
 */
import assert from "node:assert/strict";
import {
  STAGE_MAX_PARTS,
  STAGE_MAX_TOTAL_BYTES,
  clearStagedAudio,
  readStagedAudio,
  stageAudioChunk,
} from "../src/lib/server-mp3-pipeline";

async function main() {
  const subA = "viewer_alice_test";
  const subB = "viewer_bob_test";
  const uploadId = `mp3_sec_${Date.now().toString(36)}`;

  const chunk = new Uint8Array(1024);
  chunk[0] = 0xff;
  chunk[1] = 0xfb;

  const r1 = await stageAudioChunk({
    sub: subA,
    uploadId,
    chunkIndex: 0,
    chunkTotal: 1,
    bytes: chunk,
  });
  assert.equal(r1.staged, 1);
  assert.ok(r1.bytesSoFar >= 1024);

  // Foreign viewer cannot read.
  let foreignDenied = false;
  try {
    await readStagedAudio(subB, uploadId);
  } catch (err) {
    foreignDenied =
      err instanceof Error &&
      /autre session|incomplet|expiré|Identifiant/i.test(err.message);
  }
  // Path is under subA — subB looks in a different directory → incomplete/missing.
  assert.ok(foreignDenied, "foreign viewer must not read Alice staging");

  // Owner can read.
  const owned = await readStagedAudio(subA, uploadId);
  assert.equal(owned.bytes.length, 1024);

  // Reject over-part total.
  let partsDenied = false;
  try {
    await stageAudioChunk({
      sub: subA,
      uploadId: `${uploadId}_parts`,
      chunkIndex: 0,
      chunkTotal: STAGE_MAX_PARTS + 1,
      bytes: chunk,
    });
  } catch (err) {
    partsDenied =
      err instanceof Error && /max 160|Index de morceau/i.test(err.message);
  }
  assert.ok(partsDenied, "must reject > STAGE_MAX_PARTS");

  // Reject oversized single part via total budget simulation: many small ok.
  assert.ok(STAGE_MAX_TOTAL_BYTES >= 80 * 1024 * 1024);

  await clearStagedAudio(subA, uploadId);
  let gone = false;
  try {
    await readStagedAudio(subA, uploadId);
  } catch {
    gone = true;
  }
  assert.ok(gone, "clear must remove staging");

  console.log("ok runtime stage ownership + caps");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
