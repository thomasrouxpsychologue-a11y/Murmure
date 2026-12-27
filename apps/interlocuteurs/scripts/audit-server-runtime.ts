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
  assert.equal(status.buildId, "interlocuteurs-phone-audit-2026-12-27a");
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
      ["alac.m4a", ["-c:a", "alac"]],
    ];
    for (const [name, args] of formats) {
      const bytes = make(name, args, 70);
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
      assert.ok(Math.abs(run.json.durationSec - 70) < 0.5, `${name} ${run.json.durationSec}`);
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
      assert.equal(p1.json.offsetSec, 28);
      const sub = await call({ ...base, phase: "part", chunkIndex: 2, subIndex: 1, subTotal: 2 });
      assert.equal(sub.status, 200);
      assert.ok(sub.json.offsetSec > 56);
      await call({ ...base, phase: "done" });
      assert.equal((await call({ ...base, phase: "part", chunkIndex: 0 })).status, 410);
      console.log(`ok ${name}: ${prep.parts.length} slice(s) → ${run.json.partCount} parts`);
    }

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
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
