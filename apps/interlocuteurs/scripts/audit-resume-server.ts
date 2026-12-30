/** Files converted while they arrive, several imports at once and interrupted imports, through the real handlers. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adpcmBytesFor } from "../src/lib/adpcm";
import { CLIENT_UPLOAD_BYTES, MAX_AUDIO_SECONDS, MIN_UPLOAD_BYTES, PCM_RATE, STAGING_BUDGET_BYTES, STREAM_HELD_BYTES, STREAM_MAX_BYTES, STREAM_SLICE_LIMIT } from "../src/lib/audio-limits";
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

  await sql(`truncate audio_stage_parts, audio_stage_results, audio_stage_speakers, audio_stage_uploads`);
  const open = async () => (await sql<{ upload_id: string }>(`select upload_id from audio_stage_uploads where sub = 'carol'`)).map((r) => r.upload_id);
  // Only the shared budget limits open imports, never a fixed number.
  const MANY = 40;
  for (let i = 0; i < MANY; i++) {
    await pipe.stageAudioChunk({ sub: "carol", uploadId: `many_import_${i}`, chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array(8) });
  }
  assert.equal((await open()).length, MANY);
  await sql(`update audio_stage_uploads set created_at = now() - interval '3 hours' where upload_id = 'many_import_0'`);
  await pipe.sweepStaleStages();
  assert.ok((await open()).includes("many_import_0"), "an import idle for three hours can still be resumed");
  await pipe.stageAudioChunk({ sub: "carol", uploadId: "many_import_x", chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array(8) });
  assert.equal((await open()).length, MANY + 1);
  assert.ok((await open()).includes("many_import_0"), "another import evicts none while there is room");
  const budget = await import("../src/lib/stage-budget");
  budget.setStagingBudget((MANY + 1) * 8);
  try {
    await pipe.stageAudioChunk({ sub: "carol", uploadId: "many_import_y", chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array(8) });
    assert.ok(!(await open()).includes("many_import_0"), "the longest idle import gives way when room is short");
    await assert.rejects(
      pipe.stageAudioChunk({ sub: "carol", uploadId: "many_import_z", chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array(8) }),
      (err: { code?: string; alone?: boolean }) => err.code === "staging_full" && !err.alone,
    );
  } finally {
    budget.setStagingBudget(undefined);
  }
  assert.equal(await pipe.importProgress("dave", "many_import_1"), null, "progress stays private");
  await sql(`update audio_stage_uploads set created_at = now() - interval '13 hours' where upload_id = 'many_import_1'`);
  await pipe.sweepStaleStages();
  assert.ok(!(await open()).includes("many_import_1"));
  await sql(`truncate audio_stage_parts, audio_stage_uploads`);
  console.log(`ok ${MANY + 1} imports open at once within the budget, idle imports kept for hours`);

  // Abandoned imports cannot fill the database, however small or numerous.
  assert.ok(budget.SESSION_OVERHEAD_BYTES >= 64 * 1024);
  const each = 1024;
  budget.setStagingBudget(20 * (each + 8), undefined, each);
  try {
    for (let i = 0; i < 20; i++) await pipe.stageAudioChunk({ sub: "carol", uploadId: `tiny_import_${i}`, chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array(8) });
    await assert.rejects(pipe.stageAudioChunk({ sub: "carol", uploadId: "tiny_import_x", chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array(8) }), (err: { code?: string }) => err.code === "staging_full");
    await sql(`update audio_stage_uploads set created_at = now() - interval '10 minutes'`);
    for (let i = 0; i < 10; i++) await pipe.stageAudioChunk({ sub: "carol", uploadId: `next_import_${i}`, chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array(8) });
    assert.ok((await open()).length <= 20, "abandoned imports give way");
    assert.ok((await budget.stagingUsed(true)) <= 20 * (each + 8));
  } finally {
    budget.setStagingBudget(undefined);
  }
  // What is left of an import without audio is reclaimed too, and late writes leave nothing behind.
  await sql(`truncate audio_stage_parts, audio_stage_results, audio_stage_speakers, audio_stage_uploads`);
  await pipe.stageAudioChunk({ sub: "carol", uploadId: "left_import_1", chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array(8) });
  assert.equal(await pipe.claimSpeakerRef("carol", "left_import_1", 1, new Uint8Array(4000)), "S1");
  await pipe.cacheResult("carol", "left_import_1", "k", { a: 1 });
  assert.deepEqual(await pipe.readCachedResult("carol", "left_import_1", "k"), { a: 1 });
  await sql(`delete from audio_stage_parts`);
  await sql(`update audio_stage_uploads set created_at = now() - interval '10 minutes'`);
  budget.setStagingBudget(5000);
  try {
    await pipe.stageAudioChunk({ sub: "carol", uploadId: "left_import_2", chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array(3000) });
    assert.deepEqual(await open(), ["left_import_2"]);
  } finally {
    budget.setStagingBudget(undefined);
  }
  await pipe.cacheResult("carol", "left_import_1", "late", { a: 1 });
  assert.equal(await pipe.addSpeakerRef("carol", "left_import_1", new Uint8Array(10)), null);
  assert.equal((await sql(`select 1 from audio_stage_results`)).length, 0);
  await sql(`insert into audio_stage_results (sub, upload_id, result_key, payload) values ('carol', 'gone_import_1', 'k', '{}')`);
  await sql(`insert into audio_stage_uploads (sub, upload_id, chunk_total, created_at) select 'carol', 'old_import_' || i, 1, now() - interval '13 hours' from generate_series(1, 300) as i`);
  await pipe.sweepStaleStages();
  assert.deepEqual(await open(), ["left_import_2"]);
  assert.equal((await sql(`select 1 from audio_stage_results`)).length, 0);
  await sql(`truncate audio_stage_parts, audio_stage_results, audio_stage_speakers, audio_stage_uploads`);
  console.log("ok abandoned imports stay within the budget and are cleared");

  // The transcript of an 8 h recording is saved with its whole Markdown file.
  {
    const history = await import("../src/app/api/history/route");
    const markdown = await import("../src/app/api/markdown/route");
    const { sliceBytes } = await import("../src/lib/history-client");
    const { HISTORY_WRITE_BYTES } = await import("../src/lib/history-types");
    const { buildDiarizationResult, resultToTurns } = await import("../src/lib/diarization-build");
    const { turnsToMarkdown } = await import("../src/lib/diarize-md");
    const { buildMarkdownFile } = await import("../src/lib/markdown-file");
    // About 150 words a minute for eight hours, in turns of six seconds.
    const raw = Array.from({ length: 4800 }, (_, i) => ({
      speaker: "ABC"[i % 3]!,
      text: `Passage ${i} : nous avons regardé ensemble les chiffres du trimestre avant de décider de la suite du projet.`,
      start: i * 6,
      end: i * 6 + 6,
    }));
    const result = buildDiarizationResult({ title: "Journée entière", createdAt: "2026-12-30T08:00:00.000Z", method: "gpt-4o-transcribe-diarize", raw });
    const turns = resultToTurns(result).map((t) => ({ speaker: t.speaker, text: t.text }));
    const entry = { id: `audio_${Date.now()}`, result, markdown: turnsToMarkdown({ title: result.title, createdAt: result.createdAt, turns }), precision: false, uploadParts: 4700 };
    const chunks = sliceBytes(new TextEncoder().encode(JSON.stringify(entry)), HISTORY_WRITE_BYTES);
    assert.ok(chunks.length > 4);
    for (let index = 0; index < chunks.length; index++) {
      const form = new FormData();
      for (const [k, v] of Object.entries({ action: "save", id: entry.id, transferId: "tr_eight_hours", index, total: chunks.length, mode: "create" })) form.append(k, String(v));
      form.append("chunk", new Blob([chunks[index] as BlobPart]), "c.bin");
      const res = await history.POST(new Request("http://local/api/history", { method: "POST", body: form }));
      assert.equal(res.status, 200, await res.text());
    }
    assert.equal((await call({ uploadId: entry.id, phase: "resume" })).json.saved, true);
    const read = async (index: number) => (await markdown.GET(new Request(`http://local/api/markdown?id=${entry.id}&index=${index}`))).json();
    const first = await read(0);
    assert.ok(first.total > 1);
    const parts = [Buffer.from(first.data, "base64")];
    for (let i = 1; i < first.total; i++) parts.push(Buffer.from((await read(i)).data, "base64"));
    const content = Buffer.concat(parts).toString("utf8");
    assert.equal(content, buildMarkdownFile(entry).content);
    assert.match(content, /\*\*Durée\*\* : 8 h 00 min/);
    assert.ok(content.includes("Passage 0 :") && content.includes("Passage 4799 :"));
    await sql(`delete from diarization_history where id = $1`, [entry.id]);
    console.log("ok an 8 h transcript is saved with its Markdown file");
  }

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
