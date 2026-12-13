/**
 * INT-55: staging DB probe + multi-chunk SQL reassemble (embedded migrate).
 * npm run prove:stage-db
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { probeStageDb } from "../src/lib/db";
import {
  clearStagedAudio,
  readStagedAudio,
  stageAudioChunk,
} from "../src/lib/server-mp3-pipeline";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

{
  const db = readFileSync(join(root, "src/lib/db.ts"), "utf8");
  assert.match(db, /EMBEDDED_MIGRATIONS/);
  assert.match(db, /ensurePostgresReady|applyPostgresMigrations/);
  assert.match(db, /function databaseUrl/);
  const route = readFileSync(
    join(root, "src/app/api/diarize-audio/route.ts"),
    "utf8",
  );
  assert.match(route, /directRun:\s*true/);
  assert.match(route, /safeTotal === 1/);
  const chunks = readFileSync(join(root, "src/lib/diarize-chunks.ts"), "utf8");
  assert.match(chunks, /opts\.method === \"server-mp3\"/);
  assert.doesNotMatch(
    chunks,
    /server-mp3\" \|\| wholeLooksCompressed/,
  );
  const status = readFileSync(
    join(root, "src/app/api/status/route.ts"),
    "utf8",
  );
  assert.match(status, /stageDbReady/);
  assert.match(status, /interlocuteurs-phone-audit-2026-12-13k/);
  console.log("ok static INT-55: embed migrate + directRun + whole no-stage");
}

async function main() {
  const probe = await probeStageDb();
  assert.equal(probe.ready, true, probe.detail || "stage db not ready");
  assert.ok(probe.backend === "pglite" || probe.backend === "postgres");

  const sub = "viewer_int55_db";
  const uploadId = `int55_${Date.now().toString(36)}_ab`;
  const a = new Uint8Array([1, 2, 3, 4]);
  const b = new Uint8Array([5, 6, 7, 8]);
  await stageAudioChunk({
    sub,
    uploadId,
    chunkIndex: 0,
    chunkTotal: 2,
    bytes: a,
    filename: "x.mp3",
    mime: "audio/mpeg",
  });
  await stageAudioChunk({
    sub,
    uploadId,
    chunkIndex: 1,
    chunkTotal: 2,
    bytes: b,
  });
  const out = await readStagedAudio(sub, uploadId);
  assert.deepEqual([...out.bytes], [1, 2, 3, 4, 5, 6, 7, 8]);
  await clearStagedAudio(sub, uploadId);
  console.log(`ok stageDb ${probe.backend} multi-chunk reassemble`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
