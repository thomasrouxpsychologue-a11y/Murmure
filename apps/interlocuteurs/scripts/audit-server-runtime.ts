/**
 * Server path checks through the real /api/diarize-audio handler.
 * OpenAI is stubbed so failures, retries and idempotency can be exercised.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { bundledFfmpegPath } from "../src/lib/ffmpeg-normalize";
import { join } from "node:path";

process.env.OPENAI_API_KEY = "stub-key";
Object.assign(process.env, { NODE_ENV: "production" });

const ff = bundledFfmpegPath();

let openAiCalls = 0;
let openAiMode: "ok" | "500" | "429" | "401" | "slow" = "ok";
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (!String(input).includes("api.openai.com")) return realFetch(input, init);
  openAiCalls += 1;
  const body = Buffer.from(init!.body as Uint8Array).toString("latin1");
  assert.ok(body.includes("RIFF"), "OpenAI receives WAV");
  assert.ok(!body.includes('name="prompt"'));
  if (openAiMode === "500") return new Response("{}", { status: 500 });
  if (openAiMode === "429") return new Response('{"error":{"code":"rate_limit"}}', { status: 429 });
  if (openAiMode === "401") return new Response("{}", { status: 401 });
  if (openAiMode === "slow") {
    return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
  }
  return Response.json({
    text: "bonjour",
    segments: [
      { speaker: body.includes("known_speaker_names") ? "S1" : "A", text: "bonjour", start: 0.5, end: 4 },
      { speaker: "B", text: "salut", start: 5, end: 9 },
    ],
  });
}) as typeof fetch;

async function main() {
  const { POST } = await import("../src/app/api/diarize-audio/route");
  const { GET } = await import("../src/app/api/status/route");
  const { prepareClientWhisperParts } = await import("../src/lib/client-audio-chunk");
  const { readStagedAudio, stageAudioChunk, clearStagedAudio, STAGE_MAX_PARTS } = await import("../src/lib/server-mp3-pipeline");
  const { whisperTranscribeDiarized } = await import("../src/lib/openai");
  const { probeStageDb } = await import("../src/lib/db");

  const call = async (fields: Record<string, string | number>, audio?: Blob) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    if (audio) form.append("audio", audio, "chunk.bin");
    const res = await POST(new Request("http://local/api/diarize-audio", { method: "POST", body: form }));
    const json = await res.json();
    assert.notEqual(res.status, 502, `app emitted 502: ${JSON.stringify(json)}`);
    return { status: res.status, json };
  };

  const status = await (await GET(new Request("http://local/api/status"))).json();
  assert.equal(status.buildId, "interlocuteurs-phone-audit-2026-12-27c");
  assert.ok(status.ffmpegReady && status.stageDbReady && status.openaiReady);
  assert.ok((await probeStageDb()).ready);

  // Ownership and caps.
  const id = `audit_${Date.now()}`;
  await stageAudioChunk({ sub: "alice", uploadId: id, chunkIndex: 0, chunkTotal: 2, bytes: new Uint8Array([1, 2]) });
  await stageAudioChunk({ sub: "alice", uploadId: id, chunkIndex: 1, chunkTotal: 2, bytes: new Uint8Array([3]) });
  await assert.rejects(readStagedAudio("bob", id), /incomplet|expiré/);
  assert.deepEqual([...(await readStagedAudio("alice", id)).bytes], [1, 2, 3]);
  await assert.rejects(stageAudioChunk({ sub: "alice", uploadId: id, chunkIndex: 0, chunkTotal: 2, bytes: new Uint8Array(600 * 1024) }));
  await assert.rejects(stageAudioChunk({ sub: "alice", uploadId: `${id}x`, chunkIndex: 0, chunkTotal: STAGE_MAX_PARTS + 1, bytes: new Uint8Array(4) }));
  await clearStagedAudio("alice", id);
  console.log("ok staging ownership and caps");

  const dir = mkdtempSync(join(tmpdir(), "audit-server-"));
  try {
    const make = (name: string, args: string[], sec: number) => {
      const out = join(dir, name);
      execFileSync(ff, ["-y", "-f", "lavfi", "-i", `sine=frequency=220:duration=${sec}`, ...args, out], { stdio: "ignore" });
      return readFileSync(out);
    };
    const formats: [string, string[]][] = [
      ["a.mp3", ["-b:a", "64k"]],
      ["a.wav", ["-ar", "44100", "-ac", "2"]],
      ["a.m4a", ["-c:a", "aac"]],
      ["a.aac", ["-c:a", "aac"]],
      ["a.flac", []],
      ["a.caf", ["-ar", "16000"]],
      ["a.aiff", ["-ar", "16000"]],
      ["a.webm", ["-c:a", "libopus"]],
      ["a.ogg", ["-c:a", "libvorbis"]],
      ["a.opus", ["-c:a", "libopus"]],
      ["alac.m4a", ["-c:a", "alac"]],
    ];
    for (const [name, args] of formats) {
      const bytes = make(name, args, 100);
      const prep = await prepareClientWhisperParts(new File([bytes], name), name);
      const uploadId = `fmt_${Date.now()}_${name.replace(".", "_")}`;
      const base = { uploadId, engine: "openai", originalName: prep.uploadName, originalMime: prep.uploadMime, chunkTotal: prep.parts.length };
      for (let i = 0; i < prep.parts.length; i++) {
        assert.equal((await call({ ...base, phase: "stage", chunkIndex: i }, prep.parts[i])).status, 200);
      }
      const before = openAiCalls;
      const run = await call({ ...base, phase: "run", chunkIndex: 0 });
      assert.equal(run.status, 200, JSON.stringify(run.json));
      assert.equal(openAiCalls, before, "prepare must not call OpenAI");
      assert.equal(run.json.partCount, 3);
      assert.ok(Math.abs(run.json.durationSec - 100) < 0.5, `${name} ${run.json.durationSec}`);
      const again = await call({ ...base, phase: "run", chunkIndex: 0 });
      assert.equal(again.json.partCount, 3, "prepare is idempotent");

      const p0 = await call({ ...base, phase: "part", chunkIndex: 0 });
      assert.equal(p0.status, 200);
      const calls = openAiCalls;
      const p0b = await call({ ...base, phase: "part", chunkIndex: 0 });
      assert.deepEqual(p0b.json, p0.json);
      assert.equal(openAiCalls, calls, "part retry served from cache");
      const p1 = await call({ ...base, phase: "part", chunkIndex: 1 });
      assert.equal(p1.json.raw[0].speaker, p0.json.raw[0].speaker, "speaker kept across parts");
      assert.equal(p1.json.offsetSec, run.json.partStartsSec[1]);
      assert.ok(Math.abs(p0.json.lengthSec - p1.json.offsetSec - 2) < 0.01, "2 s overlap");
      const sub = await call({ ...base, phase: "part", chunkIndex: 2, subIndex: 1, subTotal: 2 });
      assert.equal(sub.status, 200);
      assert.ok(sub.json.offsetSec > run.json.partStartsSec[2]);
      await call({ ...base, phase: "done" });
      assert.equal((await call({ ...base, phase: "part", chunkIndex: 0 })).status, 410);
      console.log(`ok ${name}: ${prep.parts.length} slice(s) → ${run.json.partCount} parts`);
    }

    // Session-length input: preparation advances in bounded, idempotent steps.
    const { PREPARE_MAX_STEPS, PREPARE_STEP_SECONDS, SEGMENT_SECONDS, STAGE_TOTAL_BYTES } = await import("../src/lib/audio-limits");
    const { sql } = await import("../src/lib/db");
    const perRequest = PREPARE_STEP_SECONDS * PREPARE_MAX_STEPS;
    const longSec = perRequest + 120;
    const longMp3 = make("long.mp3", ["-ar", "16000", "-ac", "1", "-b:a", "16k"], longSec);
    const longPrep = await prepareClientWhisperParts(new File([longMp3], "long.mp3"), "long.mp3");
    const lb = { uploadId: `long_${Date.now()}`, engine: "openai", originalName: "long.mp3", chunkTotal: longPrep.parts.length };
    for (let i = 0; i < longPrep.parts.length; i++) await call({ ...lb, phase: "stage", chunkIndex: i }, longPrep.parts[i]);
    let step = await call({ ...lb, phase: "run", chunkIndex: 0 });
    assert.equal(step.json.prepared, false, JSON.stringify(step.json));
    assert.ok(step.json.preparedSec <= perRequest + 60);
    const retry = await call({ ...lb, phase: "run", chunkIndex: 0 });
    assert.equal(retry.json.prepareStep, step.json.prepareStep, "a retried step does not advance");
    assert.equal((await call({ ...lb, phase: "part", chunkIndex: 0 })).status, 410);
    let steps = 1;
    while (!step.json.prepared) {
      step = await call({ ...lb, phase: "run", chunkIndex: 0, prepareStep: step.json.prepareStep });
      assert.equal(step.status, 200, JSON.stringify(step.json));
      steps += 1;
    }
    assert.ok(steps >= 2 && steps <= PREPARE_MAX_STEPS + 1, `${steps} steps`);
    assert.ok(Math.abs(step.json.durationSec - longSec) < 1, `${step.json.durationSec}`);
    const stored = await sql<{ total: string; biggest: number }>(
      `select sum(octet_length(bytes))::bigint as total, max(octet_length(bytes)) as biggest from audio_stage_parts where upload_id = $1`,
      [lb.uploadId],
    );
    assert.ok(Number(stored[0]!.total) < longSec * 8_200, `stored ${stored[0]!.total}`);
    assert.ok(Number(stored[0]!.biggest) <= 256 * 1024);
    const last = await call({ ...lb, phase: "part", chunkIndex: step.json.partCount - 1 });
    assert.equal(last.status, 200);
    assert.ok(Math.abs(last.json.offsetSec + last.json.lengthSec - step.json.durationSec) < 0.01);
    await call({ ...lb, phase: "done" });
    console.log(`ok ${Math.round(longSec / 60)} min MP3 prepared in ${steps} bounded steps, ${Math.round(Number(stored[0]!.total) / longSec)} B/s stored`);

    const longWav = make("long.wav", ["-ar", "16000", "-ac", "1"], 11 * 60);
    const wavPrep = await prepareClientWhisperParts(new File([longWav], "long.wav"), "long.wav");
    const wb = { uploadId: `wav_${Date.now()}`, engine: "openai", originalName: wavPrep.uploadName, chunkTotal: wavPrep.parts.length };
    for (let i = 0; i < wavPrep.parts.length; i++) await call({ ...wb, phase: "stage", chunkIndex: i }, wavPrep.parts[i]);
    const wrun = await call({ ...wb, phase: "run", chunkIndex: 0 });
    assert.equal(wrun.json.prepared, true, JSON.stringify(wrun.json));
    assert.ok(Math.abs(wrun.json.durationSec - 660) < 0.1);
    const wpart = await call({ ...wb, phase: "part", chunkIndex: 10 });
    assert.equal(wpart.status, 200);
    assert.ok(wpart.json.lengthSec > SEGMENT_SECONDS - 5 && wpart.json.lengthSec <= SEGMENT_SECONDS + 0.01);
    await call({ ...wb, phase: "done" });
    assert.ok(2 * 3600 * 8_100 < STAGE_TOTAL_BYTES, "2 h of compact WAV fits");
    console.log("ok long WAV uploaded as ADPCM and read in place");

    // Missing slice is reported and repairable; failures map to retryable JSON.
    const bytes = make("m.mp3", ["-b:a", "128k"], 40);
    const prep = await prepareClientWhisperParts(new File([bytes], "m.mp3"), "m.mp3");
    const base = { uploadId: `miss_${Date.now()}`, engine: "openai", originalName: "m.mp3", chunkTotal: prep.parts.length };
    for (let i = 1; i < prep.parts.length; i++) await call({ ...base, phase: "stage", chunkIndex: i }, prep.parts[i]);
    const miss = await call({ ...base, phase: "run" });
    assert.equal(miss.json.code, "missing:0");
    await call({ ...base, phase: "stage", chunkIndex: 0 }, prep.parts[0]);
    assert.equal((await call({ ...base, phase: "run" })).status, 200);
    for (const [mode, want, retry] of [["500", 503, true], ["429", 429, true], ["401", 500, false]] as const) {
      openAiMode = mode;
      const r = await call({ ...base, phase: "part", chunkIndex: 0 });
      assert.equal(r.status, want);
      assert.equal(r.json.retryable, retry);
    }
    openAiMode = "slow";
    await assert.rejects(whisperTranscribeDiarized(new File([bytes], "m.mp3"), { timeoutMs: 200 }), (e: { code?: string }) => e.code === "slow");
    openAiMode = "ok";
    assert.equal((await call({ ...base, phase: "part", chunkIndex: 0 })).status, 200);
    await call({ ...base, phase: "done" });
    console.log("ok missing-slice repair and OpenAI failure mapping");

    const junk = await call({ uploadId: `junk_${Date.now()}`, phase: "run", chunkTotal: 1, originalName: "x.mp3" }, new Blob([new Uint8Array(5000).fill(7)]));
    assert.equal(junk.status, 422);
    const big = await call({ uploadId: `big_${Date.now()}`, phase: "stage", chunkTotal: 1 }, new Blob([new Uint8Array(600 * 1024)]));
    assert.equal(big.status, 413);
    console.log("ok unreadable audio → 422, oversized slice → 413");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // History: saved per viewer, survives the end of the import, deletable.
  {
    const history = await import("../src/app/api/history/route");
    const store = await import("../src/lib/history-store");
    const { sliceBytes } = await import("../src/lib/history-client");
    const { HISTORY_WRITE_BYTES } = await import("../src/lib/history-types");
    const { buildDiarizationResult } = await import("../src/lib/diarization-build");
    const { sql } = await import("../src/lib/db");
    const { readdirSync } = await import("node:fs");
    const applied = (await sql<{ name: string }>("select name from schema_migrations")).map((r) => r.name).sort();
    assert.deepEqual(applied, readdirSync(new URL("../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort());

    const get = async (q: string) => {
      const res = await history.GET(new Request(`http://local/api/history?${q}`));
      return { status: res.status, json: await res.json() };
    };
    const post = async (fields: Record<string, string | number>, chunk?: Uint8Array) => {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
      if (chunk) form.append("chunk", new Blob([chunk as BlobPart]), "chunk.bin");
      const res = await history.POST(new Request("http://local/api/history", { method: "POST", body: form }));
      return { status: res.status, json: await res.json() };
    };
    const save = async (entry: { id: string }, mode: string) => {
      const chunks = sliceBytes(new TextEncoder().encode(JSON.stringify(entry)), HISTORY_WRITE_BYTES);
      const transferId = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let last = { status: 0, json: {} as { entry?: { id: string } } };
      for (let index = 0; index < chunks.length; index++) {
        last = await post({ action: "save", id: entry.id, transferId, index, total: chunks.length, mode }, chunks[index]);
        if (last.status !== 200) break;
      }
      return { ...last, transferId, chunks };
    };
    const load = async (id: string) => {
      const first = await get(`id=${id}&index=0`);
      assert.equal(first.status, 200);
      const parts = [Buffer.from(first.json.data, "base64")];
      for (let i = 1; i < first.json.total; i++) parts.push(Buffer.from((await get(`id=${id}&index=${i}`)).json.data, "base64"));
      return JSON.parse(Buffer.concat(parts).toString("utf8"));
    };

    const result = buildDiarizationResult({
      title: "Séance audit",
      method: "gpt-4o-transcribe-diarize",
      raw: [
        { speaker: "A", text: "Bonjour à vous", start: 0, end: 2, confidence: 0.9 },
        { speaker: "B", text: "Merci", start: 1.5, end: 2.4 },
      ],
    });
    const entry = { id: `dia_audit_${Date.now()}`, result, markdown: "# Séance audit\n", precision: false, uploadParts: 3 };
    const created = await save(entry, "create");
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.deepEqual(await load(entry.id), JSON.parse(JSON.stringify(entry)));
    const listed = (await get("offset=0")).json.entries.find((e: { id: string }) => e.id === entry.id);
    assert.equal(listed.title, "Séance audit");
    assert.equal(listed.startedAt, result.createdAt);
    assert.equal(listed.segmentCount, 2);

    // Large edit goes through several slices.
    const edited = {
      ...entry,
      result: { ...result, speakers: result.speakers.map((s, i) => (i ? s : { ...s, label: "Alice" })) },
      markdown: "Édition éèà ".repeat(60_000),
    };
    const updated = await save(edited, "update");
    assert.ok(updated.chunks.length > 1);
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    const replay = await post(
      { action: "save", id: entry.id, transferId: updated.transferId, index: updated.chunks.length - 1, total: updated.chunks.length, mode: "update" },
      updated.chunks.at(-1),
    );
    assert.equal(replay.json.entry.id, entry.id, "a retried last slice is idempotent");
    assert.deepEqual(await load(entry.id), JSON.parse(JSON.stringify(edited)));
    assert.equal((await sql("select 1 from diarization_history_uploads where transfer_id = $1", [updated.transferId])).length, 0);

    // Another viewer sees nothing.
    assert.equal((await store.listHistory("bob")).entries.length, 0);
    await assert.rejects(store.readHistoryChunk("bob", entry.id, 0), /historique/);
    await store.deleteHistory("bob", entry.id);
    assert.equal((await get(`id=${entry.id}`)).status, 200);

    // Temporary import cleanup leaves history alone.
    const up = `hist_${Date.now()}`;
    await stageAudioChunk({ sub: "user:dev", uploadId: up, chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array([1]) });
    await clearStagedAudio("user:dev", up);
    assert.equal((await get(`id=${entry.id}`)).status, 200);

    assert.equal((await post({ action: "save", id: entry.id, transferId: "tr_bad_1234", index: 0, total: 1, mode: "create" }, new TextEncoder().encode("{}"))).status, 400);
    assert.equal((await post({ action: "save", id: entry.id, transferId: "tr_big_1234", index: 0, total: 1, mode: "create" }, new Uint8Array(HISTORY_WRITE_BYTES + 1))).status, 413);

    assert.equal((await post({ action: "delete", id: entry.id })).status, 200);
    assert.equal((await get(`id=${entry.id}`)).status, 404);
    assert.equal((await save(entry, "update")).status, 404, "an edit does not bring back a deleted entry");
    console.log("ok history save, edit, viewer scope and delete");
  }

  // A published host without a database fails fast and says why.
  const savedUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  process.env.CURSOR_APP_ID = "audit";
  const none = await probeStageDb();
  assert.equal(none.backend, "none");
  assert.equal(none.ready, false);
  await assert.rejects(
    stageAudioChunk({ sub: "alice", uploadId: `nodb_${Date.now()}`, chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array(4) }),
    (e: { code?: string; retryable?: boolean }) => e.code === "no_database" && e.retryable === false,
  );
  delete process.env.CURSOR_APP_ID;
  if (savedUrl) process.env.DATABASE_URL = savedUrl;
  console.log("ok missing database is reported without retries");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
