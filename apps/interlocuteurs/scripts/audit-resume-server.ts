/** Files converted while they arrive, several imports at once and interrupted imports, through the real handlers. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adpcmBytesFor } from "../src/lib/adpcm";
import { CLIENT_UPLOAD_BYTES, MAX_AUDIO_SECONDS, MIN_UPLOAD_BYTES, PCM_RATE, SESSION_AUDIO_SECONDS, STAGING_BUDGET_BYTES, STREAM_HELD_BYTES, STREAM_MAX_BYTES, STREAM_SLICE_LIMIT } from "../src/lib/audio-limits";
import { bundledFfmpegPath } from "../src/lib/ffmpeg-normalize";

const MIB = 1024 * 1024;

export async function auditResumeServer() {
  const { POST } = await import("../src/app/api/diarize-audio/route");
  const { sql } = await import("../src/lib/db");
  const pipe = await import("../src/lib/server-mp3-pipeline");
  const call = async (fields: Record<string, string | number>, bytes?: Uint8Array) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    if (bytes) form.append("audio", new Blob([bytes as BlobPart]), "c.bin");
    const res = await POST(new Request("http://local/api/diarize-audio", { method: "POST", body: form }));
    assert.notEqual(res.status, 502);
    return { status: res.status, json: await res.json() };
  };

  // 8 h fit at the bitrate Plaud announces and at the highest MP3 bitrate.
  assert.ok(MAX_AUDIO_SECONDS >= 8 * 3600);
  assert.ok(8 * 3600 * 40_000 <= STREAM_MAX_BYTES && STREAM_SLICE_LIMIT * MIN_UPLOAD_BYTES >= STREAM_MAX_BYTES);
  assert.ok(STREAM_HELD_BYTES + adpcmBytesFor(MAX_AUDIO_SECONDS * PCM_RATE) + 32 * MIB <= STAGING_BUDGET_BYTES);
  assert.ok(pipe.STAGE_MAX_UPLOADS_PER_VIEWER > 2);
  assert.ok(pipe.STAGE_MAX_UPLOADS_PER_VIEWER * adpcmBytesFor(SESSION_AUDIO_SECONDS * PCM_RATE) <= STAGING_BUDGET_BYTES);

  await sql(`truncate audio_stage_parts, audio_stage_results, audio_stage_speakers, audio_stage_uploads`);
  const open = async () => (await sql<{ upload_id: string }>(`select upload_id from audio_stage_uploads where sub = 'carol'`)).map((r) => r.upload_id);
  for (let i = 0; i < pipe.STAGE_MAX_UPLOADS_PER_VIEWER; i++) {
    await pipe.stageAudioChunk({ sub: "carol", uploadId: `many_import_${i}`, chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array(8) });
  }
  assert.equal((await open()).length, pipe.STAGE_MAX_UPLOADS_PER_VIEWER);
  await sql(`update audio_stage_uploads set created_at = now() - interval '3 hours' where upload_id = 'many_import_0'`);
  await pipe.sweepStaleStages();
  assert.ok((await open()).includes("many_import_0"), "an import idle for three hours can still be resumed");
  await pipe.stageAudioChunk({ sub: "carol", uploadId: "many_import_x", chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array(8) });
  assert.equal((await open()).length, pipe.STAGE_MAX_UPLOADS_PER_VIEWER);
  assert.ok(!(await open()).includes("many_import_0"), "the longest idle import gives way");
  assert.equal(await pipe.importProgress("dave", "many_import_1"), null, "progress stays private");
  await sql(`update audio_stage_uploads set created_at = now() - interval '13 hours' where upload_id = 'many_import_1'`);
  await pipe.sweepStaleStages();
  assert.ok(!(await open()).includes("many_import_1"));
  await sql(`truncate audio_stage_parts, audio_stage_uploads`);
  console.log(`ok ${pipe.STAGE_MAX_UPLOADS_PER_VIEWER} imports open at once, idle imports kept for hours`);

  const dir = mkdtempSync(join(tmpdir(), "audit-resume-"));
  try {
    // Silence, then a tone from 700 s on.
    const seconds = 1000;
    for (const [name, args] of [["s.mp3", ["-ar", "44100", "-b:a", "64k"]]] as const) {
      const out = join(dir, name);
      execFileSync(bundledFfmpegPath(), ["-y", "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=16000:duration=${seconds - 700}`, "-af", "volume=4,adelay=700000", ...args, out], { stdio: "ignore" });
      const bytes = readFileSync(out);
      const each = CLIENT_UPLOAD_BYTES;
      const base = { uploadId: `stream_${Date.now()}`, chunkTotal: Math.ceil(bytes.length / each), originalName: name, engine: "openai", streamSize: bytes.length, streamSlice: each };
      const send = async (from: number, n: number) => {
        for (let i = from; i < Math.min(base.chunkTotal, from + n); i++) {
          const r = await call({ ...base, phase: "stage", chunkIndex: i }, bytes.subarray(i * each, (i + 1) * each));
          assert.equal(r.status, 200, JSON.stringify(r.json));
        }
      };
      assert.equal((await call({ ...base, phase: "stage", chunkIndex: 0 }, bytes.subarray(0, 100))).status, 400);
      await send(0, 2);
      let r = await call({ ...base, phase: "run" });
      let asked = 0;
      let freed = false;
      while (r.status === 200 && !r.json.prepared) {
        if (r.json.need != null) {
          asked++;
          await send(r.json.need, 8);
        }
        const [held] = await sql<{ lo: number }>(`select min(chunk_index) as lo from audio_stage_parts where upload_id = $1`, [base.uploadId]);
        if (Number(held!.lo) > 0 && !freed) {
          freed = true;
          await send(0, 1);
          const state = (await call({ ...base, phase: "resume" })).json;
          assert.ok(state.found && state.state.streamed && state.state.staged[0] === 0 && state.progress.prepareStep === r.json.prepareStep);
        }
        r = await call({ ...base, phase: "run", prepareStep: r.json.prepareStep });
      }
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.ok(asked > 1 && freed, "sent in stretches and erased once converted");
      assert.ok(Math.abs(r.json.durationSec - seconds) < 1, `${name} ${r.json.durationSec}`);
      const { pcm, offsetSec } = await pipe.readWindowPcm("user:dev", base.uploadId, { fromMs: 698_000, toMs: 702_000, exactFrom: true });
      const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      let i = 0;
      while (Math.abs(view.getInt16(i * 2, true)) < 4000) i++;
      assert.ok(Math.abs(offsetSec + i / PCM_RATE - 700) < 0.15, `${name} tone at ${offsetSec + i / PCM_RATE}`);
      assert.equal((await sql(`select 1 from audio_stage_parts where upload_id = $1 and chunk_index < 100000`, [base.uploadId])).length, 0);

      // Finished parts come back page by page.
      const part = await call({ ...base, phase: "part", chunkIndex: 0, fromMs: 0, toMs: 20_000 });
      assert.equal(part.status, 200, JSON.stringify(part.json));
      await sql(
        `insert into audio_stage_results (sub, upload_id, result_key, payload)
         select 'user_dev', $1, 'openai:w:' || (i * 10000 + 100000) || ':' || (i * 10000 + 110000) || ':1', $2 from generate_series(1, 70) as i`,
        [base.uploadId, JSON.stringify({ ...part.json, filler: "x".repeat(6000) })],
      );
      const state = (await call({ uploadId: base.uploadId, phase: "resume" })).json;
      assert.ok(state.found && state.state.uploaded && state.progress.prepared && state.next);
      const all = [...state.done];
      for (let after = state.next; after; ) {
        const more = (await call({ uploadId: base.uploadId, phase: "resume", after })).json;
        assert.ok(JSON.stringify(more).length < 300 * 1024);
        all.push(...more.done);
        after = more.next;
      }
      assert.equal(all.length, 71);
      assert.deepEqual(all.find((d) => d.fromMs === 0), { engine: "openai", fromMs: 0, toMs: 20_000, part: part.json });
      assert.ok(all.find((d) => d.fromMs === 110_000).exactFrom);
      await call({ ...base, phase: "done" });
      assert.equal((await call({ uploadId: base.uploadId, phase: "resume" })).json.found, false);
      console.log(`ok ${name} converted while it arrives, finished parts read back`);
    }

    // What cannot be read in stretches is asked for whole when it fits, and refused beyond.
    const junk = new Uint8Array(5 * MIB).fill(7);
    const each = 512 * 1024;
    const base = { uploadId: `junk_${Date.now()}`, chunkTotal: 10, originalName: "j.mp3", streamSize: junk.length, streamSlice: each };
    for (let i = 0; i < 10; i++) await call({ ...base, phase: "stage", chunkIndex: i }, junk.subarray(i * each, (i + 1) * each));
    assert.equal((await call({ ...base, phase: "run" })).json.whole, true);
    await call({ ...base, phase: "done" });
    const huge = STREAM_MAX_BYTES + each;
    assert.equal((await call({ uploadId: "huge_stream", phase: "stage", chunkIndex: 0, chunkTotal: 2000, streamSize: huge, streamSlice: each }, junk.subarray(0, each))).status, 422);
    const far = 400 * MIB;
    assert.equal((await call({ uploadId: "far_stream", phase: "stage", chunkIndex: 700, chunkTotal: far / each, streamSize: far, streamSlice: each }, junk.subarray(0, each))).status, 409);
    assert.equal((await call({ uploadId: "far_stream", phase: "resume" })).json.found, false);
    console.log("ok limits of files sent in stretches");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
