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
// The real model runs once, in the dedicated check below.
process.env.VOICE_EMBEDDINGS = "off";
Object.assign(process.env, { NODE_ENV: "production" });

const ff = bundledFfmpegPath();

let openAiCalls = 0;
let openAiMode: "ok" | "500" | "429" | "401" | "slow" = "ok";
let diarizeEnglish = false;
let frenchFailures = 0;
let frenchCalls = 0;
let spokenEnglish = false;
let translateFails = false;
let translateCalls = 0;
let keywordsSeen: string[] = [];
let rejectKeywords = false;
let refsSeen = 0;
let timingMode: "none" | "ok" | "fail" = "none";
let timingCalls = 0;
let spoken: string | null = null;
let hang = false;
let streamMode: "off" | "full" | "partial" | "stall" | "refused" = "off";
let streamCalls = 0;
let burstAt = 3_000;
let quotaOn: "" | "all" | "gpt-transcribe" | "whisper-1" | "chat" = "";
const QUOTA_BODY = JSON.stringify({ error: { message: "You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.", type: "insufficient_quota", param: null, code: "credit_balance_exhausted" } });
const LONG_WORDS = Array.from({ length: 36 }, (_, i) => ({ word: ["bonjour", "merci", "demain", "travail"][i % 4]!, start: i + 0.2, end: i + 0.6 }));
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (hang && /api\.openai\.com|precision\.invalid/.test(String(input))) return new Promise<Response>(() => undefined);
  if (!String(input).includes("api.openai.com")) return realFetch(input, init);
  openAiCalls += 1;
  if (String(input).endsWith("/chat/completions")) {
    translateCalls += 1;
    if (quotaOn === "chat") return new Response(QUOTA_BODY, { status: 429 });
    if (translateFails) return new Response("{}", { status: 500 });
    const req = JSON.parse(String(init!.body)) as { messages: { content: string }[] };
    const { passages } = JSON.parse(req.messages[1]!.content) as { passages: string[] };
    const second = (req as { model?: string }).model === "gpt-4.1-mini";
    const out = passages.map((p) =>
      p === "Thanks for the meeting." ? "Merci pour la réunion." : second && p === "Where is the budget?" ? "Où est le budget ?" : p,
    );
    return Response.json({ choices: [{ message: { content: JSON.stringify({ passages: out }) } }] });
  }
  const body = Buffer.from(init!.body as Uint8Array).toString("latin1");
  assert.ok(body.includes("RIFF"), "OpenAI receives WAV");
  assert.ok(!body.includes('name="prompt"'));
  const model = body.match(/name="model"\r\n\r\n([^\r]*)/)?.[1];
  if (quotaOn && (quotaOn === "all" || quotaOn === model)) return new Response(QUOTA_BODY, { status: 429 });
  if (streamMode !== "off") {
    if (model === "whisper-1") return Response.json({ words: LONG_WORDS });
    if (model === "gpt-transcribe") return Response.json({ text: LONG_WORDS.map((w) => w.word).join(" ") });
    const segs = LONG_WORDS.map((w, i) => ({ type: "transcript.text.segment", speaker: i % 8 < 4 ? "A" : "B", text: w.word, start: w.start, end: w.end }));
    if (!body.includes('name="stream"\r\n\r\ntrue\r\n')) return Response.json({ segments: segs });
    streamCalls += 1;
    if (streamMode === "refused") return new Response('{"error":{"param":"stream","message":"stream is not supported"}}', { status: 400 });
    const enc = new TextEncoder();
    const ev = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
    const mode = streamMode;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        if (mode === "full") {
          for (const g of segs) c.enqueue(ev(g));
          c.enqueue(ev({ type: "transcript.text.done", text: "" }));
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
          return;
        }
        if (mode === "partial") setTimeout(() => { for (const g of segs.slice(0, 12)) c.enqueue(ev(g)); }, burstAt);
        init!.signal!.addEventListener("abort", () => c.error(new Error("aborted")));
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  }
  if (body.includes('name="model"\r\n\r\nwhisper-1\r\n')) {
    timingCalls += 1;
    assert.ok(body.includes('name="language"\r\n\r\nfr\r\n'), "word timing call asks for French");
    assert.ok(body.includes('name="timestamp_granularities[]"\r\n\r\nword\r\n'));
    assert.ok(!body.includes("known_speaker") && !body.includes("keywords[]"));
    if (timingMode === "fail") return new Response("{}", { status: 500 });
    if (timingMode === "none") return Response.json({ text: "" });
    const said = spokenEnglish ? "Thanks for the meeting" : "Merci pour la réunion";
    const at = (text: string, t: number) => text.split(" ").map((word, i) => ({ word, start: t + i * 0.5, end: t + i * 0.5 + 0.4 }));
    return Response.json({ text: "texte ignoré", words: [...at("Bonjour à tous", 1), ...at(said, 6)] });
  }
  const isFrenchCall = body.includes('name="model"\r\n\r\ngpt-transcribe\r\n');
  if (isFrenchCall) {
    frenchCalls += 1;
    assert.ok(body.includes('name="languages[]"\r\n\r\nfr\r\n'), "French text call asks for French");
    assert.ok(!body.includes("known_speaker"));
  } else {
    assert.ok(body.includes('name="language"\r\n\r\nfr\r\n'), "diarization call asks for French");
  }
  const keywords = [...Buffer.from(init!.body as Uint8Array).toString("utf8").matchAll(/name="keywords\[\]"\r\n\r\n([^\r]*)\r\n/g)].map((m) => m[1]!);
  if (isFrenchCall) {
    keywordsSeen = keywords;
    if (rejectKeywords && keywords.length) return new Response('{"error":{"code":"invalid_value"}}', { status: 400 });
  } else {
    assert.equal(keywords.length, 0, "no keywords on the diarization call");
    refsSeen = body.split('name="known_speaker_names[]"').length - 1;
  }
  if (isFrenchCall && frenchFailures > 0) {
    frenchFailures -= 1;
    return new Response("{}", { status: 500 });
  }
  if (openAiMode === "500") return new Response("{}", { status: 500 });
  if (openAiMode === "429") return new Response('{"error":{"code":"rate_limit"}}', { status: 429 });
  if (openAiMode === "401") return new Response("{}", { status: 401 });
  if (openAiMode === "slow" && !(quotaOn && isFrenchCall)) {
    return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
  }
  if (isFrenchCall) {
    const second = spokenEnglish ? "Thanks for the meeting." : "Merci pour la réunion.";
    return Response.json({ text: spoken ?? `Bonjour à tous. ${second}`, languages: [{ code: "fr" }] });
  }
  return Response.json({
    text: "bonjour",
    segments: [
      { speaker: body.includes("known_speaker_names") ? "S1" : "A", text: diarizeEnglish ? "Hello everyone." : "Bonjour à tous.", start: 0.5, end: 4 },
      { speaker: "B", text: diarizeEnglish ? "Thanks for the meeting." : "Merci pour la réunion.", start: 5, end: 9 },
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
  assert.equal(status.buildId, "interlocuteurs-phone-audit-2026-12-31c");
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

    // Cuts land in pauses without adding parts; options reach the right call.
    const { wrapPcm16k } = await import("../src/lib/wav-split");
    const { planParts, subRange } = await import("../src/lib/server-mp3-pipeline");
    const pauses = [30, 70];
    const pcm = new Int16Array(100 * 16000);
    for (let i = 0; i < pcm.length; i++) {
      const t = i / 16000;
      pcm[i] = pauses.some((p) => Math.abs(t - p) < 0.4) ? 0 : Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / 16000));
    }
    const wav = wrapPcm16k(new Uint8Array(pcm.buffer));
    const { pickVoiceRefs, searchRanges } = await import("../src/lib/voice-refs");
    const two = new Int16Array(120 * 16000);
    for (let i = 0; i < two.length; i++) two[i] = (i % 2 ? 1 : -1) * (Math.floor(i / (20 * 16000)) % 2 ? 6000 : 3000);
    const twoBytes = new Uint8Array(two.buffer);
    const stretches = searchRanges(two.length).map((r) => ({ at: r.from, pcm: twoBytes.subarray(r.from * 2, r.to * 2) }));
    const voiceOf = (b: Uint8Array) => (Math.abs(new DataView(b.buffer, b.byteOffset).getInt16(0, true)) > 4500 ? 1 : 0);
    const picked = await pickVoiceRefs(stretches, 4, 5_000, async (b) => (voiceOf(b) ? [1, 0] : [0, 1]));
    assert.deepEqual(picked!.map((c) => voiceOf(c.pcm)), [0, 1], "one reference per voice");
    assert.equal(await pickVoiceRefs(stretches, 4, 5_000, async () => null), null);
    const inner = subRange(new Uint8Array(pcm.buffer, 20 * 32000, 24 * 32000), 1, 2);
    assert.ok(Math.abs(20 + inner.start / 32000 + inner.overlapSec / 2 - 30) < 0.4, "sub-split in a pause");
    for (const direct of [true, false]) {
      const up: { parts: File[]; uploadName: string } = direct
        ? { parts: Array.from({ length: Math.ceil(wav.length / 400_000) }, (_, i) => new File([wav.subarray(i * 400_000, (i + 1) * 400_000) as BlobPart], "p.wav")), uploadName: "p.wav" }
        : await prepareClientWhisperParts(new File([wav as BlobPart], "p.wav"), "p.wav");
      const ob = { uploadId: `opt_${Date.now()}_${direct}`, engine: "openai", originalName: up.uploadName, chunkTotal: up.parts.length, speakerCount: 2, vocabulary: "Thévenet, EMDR" };
      for (let i = 0; i < up.parts.length; i++) await call({ ...ob, phase: "stage", chunkIndex: i }, up.parts[i]);
      const run = await call({ ...ob, phase: "run", chunkIndex: 0 });
      assert.equal(run.json.partCount, planParts(pcm.length).length);
      run.json.partStartsSec.slice(1).forEach((st: number, i: number) => assert.ok(Math.abs(st + 1 - pauses[i]!) < 0.4, `cut at ${st + 1}`));
      const none = await call({ ...ob, phase: "refs" });
      assert.equal(none.json.ready, false, "without voice analysis the client falls back to sequential parts");
      if (!direct) {
        delete process.env.VOICE_EMBEDDINGS;
        timingMode = "ok";
      }
      const first = await call({ ...ob, phase: "part", chunkIndex: 0 });
      process.env.VOICE_EMBEDDINGS = "off";
      timingMode = "none";
      assert.equal(first.status, 200, JSON.stringify(first.json));
      assert.deepEqual(keywordsSeen, ["Thévenet", "EMDR"]);
      if (!direct) {
        assert.equal(first.json.voices.S1.vec.length, 256, "voice embedding computed");
        assert.deepEqual(first.json.raw.map((s: { text: string }) => s.text), ["Bonjour à tous.", "Merci pour la réunion."]);
        assert.deepEqual(first.json.raw[1].wordTimes.slice(0, 2), [6, 6.4], "measured word times returned");
        assert.ok(first.json.windows.length > 0 && first.json.windows[0].v.length > 300, "voice windows returned");
      }
      assert.ok(first.json.lengthSec <= 45);
      rejectKeywords = true;
      const second = await call({ ...ob, phase: "part", chunkIndex: 1 });
      rejectKeywords = false;
      assert.equal(second.status, 200, "rejected vocabulary does not fail the import");
      assert.equal(refsSeen, 2);
      await call({ ...ob, phase: "done" });
    }
    const countedId = `count_${Date.now()}`;
    const counted = await prepareClientWhisperParts(new File([wav as BlobPart], "count.wav"), "count.wav");
    for (let i = 0; i < counted.parts.length; i++) await call({ uploadId: countedId, engine: "openai", originalName: "count.wav", chunkTotal: counted.parts.length, phase: "stage", chunkIndex: i }, counted.parts[i]);
    await call({ uploadId: countedId, engine: "openai", originalName: "count.wav", chunkTotal: counted.parts.length, phase: "run", chunkIndex: 0 });
    delete process.env.VOICE_EMBEDDINGS;
    const proposal = await call({ uploadId: countedId, phase: "count" });
    process.env.VOICE_EMBEDDINGS = "off";
    assert.equal(proposal.status, 200, JSON.stringify(proposal.json));
    assert.ok(proposal.json.speakerCount == null || (proposal.json.speakerCount >= 1 && proposal.json.speakerCount <= 20));
    await call({ uploadId: countedId, phase: "done" });
    console.log("ok cuts in pauses, voice embeddings, vocabulary keywords, speaker-count proposal");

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
    const { MAX_AUDIO_SECONDS, STAGE_SLICE_LIMIT, MIN_UPLOAD_BYTES } = await import("../src/lib/audio-limits");
    assert.ok(MAX_AUDIO_SECONDS * 8_200 < STAGE_TOTAL_BYTES && 4 * 3600 * 16_000 < STAGE_TOTAL_BYTES, "the longest recording fits as prepared audio, and 4 h at 128 kbit/s");
    assert.ok(STAGE_SLICE_LIMIT * MIN_UPLOAD_BYTES >= STAGE_TOTAL_BYTES);
    console.log("ok long WAV uploaded as ADPCM and read in place");

    // Recordings beyond two hours, in more than 1024 slices.
    {
      const { adpcmBytesFor, adpcmWavHeader } = await import("../src/lib/adpcm");
      const samples = 3 * 3600 * 16000;
      const each = 80 * 1024;
      const body = Buffer.alloc(each, 0x11);
      const head = Buffer.from(body);
      head.set(adpcmWavHeader(samples));
      const hb = { uploadId: `hours_${Date.now()}`, engine: "openai", originalName: "audio.wav", chunkTotal: Math.ceil((adpcmBytesFor(samples) + 60) / each) };
      assert.ok(hb.chunkTotal > 1024);
      await stageAudioChunk({ sub: "user:dev", uploadId: hb.uploadId, chunkIndex: 0, chunkTotal: hb.chunkTotal, bytes: head });
      await sql(
        `insert into audio_stage_parts (sub, upload_id, chunk_index, bytes)
         select 'user_dev', $1, i, $2::bytea from generate_series(1, $3::int - 1) as i`,
        [hb.uploadId, body, hb.chunkTotal],
      );
      const hrun = await call({ ...hb, phase: "run", chunkIndex: 0 });
      assert.equal(hrun.json.prepared, true, JSON.stringify(hrun.json));
      assert.ok(Math.abs(hrun.json.durationSec - 3 * 3600) < 0.1);
      const meta = await sql<{ meta_json: string }>(`select meta_json from audio_stage_uploads where upload_id = $1`, [hb.uploadId]);
      assert.ok(meta[0]!.meta_json.length < 1000, "layout stays small");
      const hpart = await call({ ...hb, phase: "part", chunkIndex: hrun.json.partCount - 2, fromMs: 10_000_000, toMs: 10_020_000 });
      assert.equal(hpart.status, 200, JSON.stringify(hpart.json));
      assert.ok(Math.abs(hpart.json.offsetSec - 9999) <= 1.1);
      await call({ ...hb, phase: "done" });
      console.log("ok 3 h recording prepared and read near its end");
    }

    // Large uploads are decoded in place, across several preparation steps.
    {
      const { setWholeCopyLimit } = await import("../src/lib/staged-source");
      setWholeCopyLimit(0);
      try {
        for (const [name, args] of [["p.mp3", ["-b:a", "32k"]], ["p.aac", ["-c:a", "aac", "-b:a", "32k"]], ["p.m4a", ["-c:a", "aac", "-b:a", "32k"]], ["p.ogg", ["-c:a", "libvorbis"]]] as const) {
          const data = make(name, [...args], 700);
          const pp = await prepareClientWhisperParts(new File([data], name), name);
          const pb = { uploadId: `place_${Date.now()}`, engine: "openai", originalName: name, chunkTotal: pp.parts.length };
          for (let i = 0; i < pp.parts.length; i++) await call({ ...pb, phase: "stage", chunkIndex: i }, pp.parts[i]);
          let r = await call({ ...pb, phase: "run", chunkIndex: 0 });
          while (r.status === 200 && !r.json.prepared) r = await call({ ...pb, phase: "run", chunkIndex: 0, prepareStep: r.json.prepareStep });
          assert.equal(r.status, 200, JSON.stringify(r.json));
          assert.ok(Math.abs(r.json.durationSec - 700) < 1, `${name} ${r.json.durationSec}`);
          await call({ ...pb, phase: "done" });
        }
      } finally {
        setWholeCopyLimit(undefined);
      }
      console.log("ok large uploads decoded in place");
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
    frenchFailures = 2;
    const noFrench = await call({ ...base, phase: "part", chunkIndex: 0 });
    assert.equal(noFrench.status, 503, "no diarized fallback when the French text fails");
    assert.equal(noFrench.json.retryable, true);
    translateFails = true;
    const noTranslation = await call({ ...base, phase: "part", chunkIndex: 0 });
    assert.equal(noTranslation.status, 503, "no untranslated fallback");
    translateFails = false;
    spokenEnglish = true;
    diarizeEnglish = true;
    frenchFailures = 1;
    const before = frenchCalls;
    const fr = await call({ ...base, phase: "part", chunkIndex: 0 });
    assert.equal(fr.status, 200);
    assert.equal(frenchCalls - before, 2, "French text retried once");
    assert.deepEqual(fr.json.raw.map((s: { text: string }) => s.text), ["Bonjour à tous.", "Merci pour la réunion."]);
    assert.deepEqual(fr.json.raw.map((s: { start: number; end: number }) => [s.start, s.end]), [[0.5, 4], [5, 9]]);
    assert.ok(translateCalls > 0);
    timingMode = "ok";
    const timed = await whisperTranscribeDiarized(new File([bytes], "m.mp3"));
    assert.deepEqual(timed.segments.map((s) => [s.speaker, s.text, s.wordTimes?.[0]]), [
      ["A", "Bonjour à tous.", 1],
      ["B", "Merci pour la réunion.", 6],
    ]);
    timingMode = "fail";
    const untimed = await whisperTranscribeDiarized(new File([bytes], "m.mp3"));
    assert.deepEqual(untimed.segments.map((s) => [s.text, s.wordTimes]), [["Bonjour à tous.", undefined], ["Merci pour la réunion.", undefined]]);
    assert.ok(timingCalls > 0);
    timingMode = "none";
    diarizeEnglish = false;
    spokenEnglish = false;
    await call({ ...base, phase: "done" });
    console.log("ok missing-slice repair, OpenAI failure mapping and French transcript");

    // Foreign titles inside French never block an import; foreign sentences are still translated.
    const tb = { ...base, uploadId: `titles_${Date.now()}` };
    for (let i = 0; i < prep.parts.length; i++) await call({ ...tb, phase: "stage", chunkIndex: i }, prep.parts[i]);
    assert.equal((await call({ ...tb, phase: "run" })).status, 200);
    const titled = "Game of Thrones, tu mets Game of Thrones, genre l'épisode qui va sortir là.";
    spoken = `${titled} Call of Duty ou The Last of Us ? Where is the budget?`;
    const titles = await call({ ...tb, phase: "part", chunkIndex: 0 });
    spoken = null;
    assert.equal(titles.status, 200, JSON.stringify(titles.json));
    assert.equal(titles.json.raw.map((s: { text: string }) => s.text).join(" "), `${titled} Call of Duty ou The Last of Us ? Où est le budget ?`);
    console.log("ok foreign titles pass and foreign sentences are translated");

    // Every request answers within the 24 s budget, even when a backend never does.
    const { REQUEST_BUDGET_MS } = await import("../src/lib/audio-limits");
    const { startBudget } = await import("../src/lib/request-budget");
    assert.equal(REQUEST_BUDGET_MS, 24_000);
    assert.ok(startBudget(REQUEST_BUDGET_MS, 0).workEnd < REQUEST_BUDGET_MS);
    const realSetTimeout = globalThis.setTimeout;
    const armed: number[] = [];
    globalThis.setTimeout = ((fn: () => void, ms = 0, ...rest: unknown[]) => {
      if (ms < 18_500 || ms > 60_000) return realSetTimeout(fn, ms, ...rest);
      armed.push(ms);
      return realSetTimeout(fn, ms - 18_000, ...rest);
    }) as unknown as typeof setTimeout;
    try {
      openAiMode = "slow";
      const slow = await call({ ...tb, phase: "part", chunkIndex: 0, subIndex: 0, subTotal: 2 });
      openAiMode = "ok";
      assert.equal(slow.status, 503);
      assert.equal(slow.json.code, "slow", "a slow part ends inside the budget and can be split");
      hang = true;
      process.env.DIARIZE_PRECISION_URL = "http://precision.invalid";
      process.env.DIARIZE_PRECISION_TOKEN = "stub";
      for (const engine of ["openai", "precision"]) {
        const stuck = await call({ ...tb, engine, phase: "part", chunkIndex: 0, subIndex: 1, subTotal: 2 });
        assert.equal(stuck.status, 503);
        assert.equal(stuck.json.retryable, true);
      }
    } finally {
      globalThis.setTimeout = realSetTimeout;
      hang = false;
      delete process.env.DIARIZE_PRECISION_URL;
      delete process.env.DIARIZE_PRECISION_TOKEN;
    }
    assert.ok(armed.length >= 6 && armed.every((ms) => ms <= REQUEST_BUDGET_MS), `timers ${armed}`);
    await call({ ...tb, phase: "done" });
    console.log("ok requests stay within the 24 s budget");

    // Calls sized during the import.
    const ab = { ...base, uploadId: `adapt_${Date.now()}` };
    for (let i = 0; i < prep.parts.length; i++) await call({ ...ab, phase: "stage", chunkIndex: i }, prep.parts[i]);
    assert.equal((await call({ ...ab, phase: "run" })).status, 200);
    const win = (fromMs: number, toMs?: number, exactFrom?: number) =>
      call({ ...ab, phase: "part", chunkIndex: 0, fromMs, ...(toMs ? { toMs } : {}), ...(exactFrom ? { exactFrom } : {}) });
    for (const who of ["all", "gpt-transcribe", "whisper-1", "chat"] as const) {
      quotaOn = who;
      openAiMode = who === "all" ? "ok" : "slow";
      const t = Date.now();
      const r = await win(0);
      assert.equal(r.status, 500, who);
      assert.equal(r.json.retryable, false);
      assert.equal(r.json.code, "quota");
      assert.match(r.json.error, /Crédits OpenAI épuisés/);
      assert.ok(Date.now() - t < 6_000, "exhausted credits stop at once");
    }
    quotaOn = "";
    openAiMode = "ok";
    const left = await win(0, 20_000);
    const right = await win(20_000);
    assert.equal(left.status, 200, JSON.stringify(left.json));
    assert.ok(left.json.diarizeMs > 0 && left.json.budgetMs <= REQUEST_BUDGET_MS);
    assert.ok(Math.abs(left.json.lengthSec - right.json.offsetSec - 2) < 0.01, "neighbouring windows overlap by 2 s");
    assert.equal((await win(0, 90_000)).status, 400);
    streamMode = "full";
    const full = await win(0);
    assert.equal(streamCalls, 1);
    assert.equal(full.json.resumeMs, undefined);
    assert.equal(full.json.raw.map((s: { text: string }) => s.text).join(" ").split(" ").length, 36);
    streamMode = "refused";
    assert.equal((await win(1_000)).status, 200, "a refused stream falls back to a plain call");
    const clip = new File([wrapPcm16k(new Uint8Array(pcm.buffer, 0, 40 * 32000)) as BlobPart], "l.wav", { type: "audio/wav" });
    streamMode = "partial";
    burstAt = 500;
    const kept = await whisperTranscribeDiarized(clip, { adaptive: true, timeoutMs: 8_000 });
    assert.ok(Math.abs(kept.keptSec! - 11.6) < 0.01, `${kept.keptSec}`);
    assert.ok(kept.diarizeMs! > (7_000 * 11.6) / 40, `an unfinished call counts as slow: ${kept.diarizeMs}`);
    assert.equal(kept.text.split(" ").length, 12, "only the words of the kept beginning");
    globalThis.setTimeout = ((fn: () => void, ms = 0, ...rest: unknown[]) =>
      realSetTimeout(fn, ms > 18_500 && ms <= 60_000 ? ms - 18_000 : ms, ...rest)) as unknown as typeof setTimeout;
    try {
      streamMode = "stall";
      const later = await win(5_000);
      assert.equal(later.status, 200);
      assert.equal(later.json.deferred, true, "a slow call asks for shorter pieces");
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    streamMode = "partial";
    burstAt = 20_500;
    delete process.env.VOICE_EMBEDDINGS;
    // Only the call's timers are shortened: voice analysis runs at real speed, so the
    // request's own deadline (its first timer) stays real.
    let outer = true;
    globalThis.setTimeout = ((fn: () => void, ms = 0, ...rest: unknown[]) => {
      const keep = outer;
      outer = false;
      return realSetTimeout(fn, !keep && ms > 18_500 && ms <= 60_000 ? ms - 16_000 : ms, ...rest);
    }) as unknown as typeof setTimeout;
    try {
      const part = await win(2_000);
      assert.equal(part.status, 200, JSON.stringify(part.json));
      assert.ok(Math.abs(part.json.lengthSec - 11.6) < 0.01, `${part.json.lengthSec}`);
      assert.equal(part.json.resumeMs, Math.round((part.json.offsetSec + 9.6) * 1000));
      const labels = new Set(part.json.raw.map((s: { speaker: string }) => s.speaker));
      assert.ok(Object.keys(part.json.voices).length > 0 && Object.keys(part.json.voices).every((l) => labels.has(l)), "partial result keeps its voices");
    } finally {
      globalThis.setTimeout = realSetTimeout;
      process.env.VOICE_EMBEDDINGS = "off";
    }
    streamMode = "full";
    const resumed = await win(9_600, undefined, 1);
    assert.ok(Math.abs(resumed.json.offsetSec - 9.6) < 0.001);
    streamMode = "off";
    await call({ ...ab, phase: "done" });
    console.log("ok adaptive windows, partial streams and exhausted credits");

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

    // The Markdown file follows the entry.
    const markdown = await import("../src/app/api/markdown/route");
    const { viewerTag } = await import("../src/lib/viewer-tag");
    const getMd = async (q: string, headers: Record<string, string> = {}) => {
      const res = await markdown.GET(new Request(`http://local/api/markdown?${q}`, { headers }));
      return { status: res.status, json: await res.json(), cache: res.headers.get("cache-control") };
    };
    const storedMd = async () => (await sql<{ content: string; filename: string }>("select content, filename from diarization_markdown where sub = 'user:dev' and id = $1", [entry.id]))[0];
    assert.match((await storedMd())!.content, /\*\*Locuteurs\*\* : Alice, Locuteur 2/);
    const firstMd = await getMd(`id=${entry.id}`);
    assert.equal(firstMd.cache, "private, no-store");
    assert.ok(firstMd.json.total > 1);
    const mdParts = [Buffer.from(firstMd.json.data, "base64")];
    for (let i = 1; i < firstMd.json.total; i++) mdParts.push(Buffer.from((await getMd(`id=${entry.id}&index=${i}`)).json.data, "base64"));
    assert.equal(Buffer.concat(mdParts).toString("utf8"), (await storedMd())!.content);
    const corrected = { ...edited, markdown: "# Séance audit\n\nTexte corrigé\u0000" };
    assert.equal((await save(corrected, "update")).status, 200);
    assert.ok((await storedMd())!.content.endsWith("## Diarisation\n\nTexte corrigé\n"));
    // An entry saved before files existed gets one.
    await sql("delete from diarization_markdown where id = $1", [entry.id]);
    assert.ok((await getMd("offset=0")).json.files.some((f: { id: string; filename: string }) => f.id === entry.id && f.filename.endsWith("_Seance_audit.md")));
    assert.ok(await storedMd());
    assert.equal((await store.listMarkdownFiles("bob")).files.length, 0);
    await assert.rejects(store.readMarkdownChunk("bob", entry.id, 0), /historique/);
    const nonce = "n".repeat(24);
    assert.equal((await getMd(`n=${nonce}&v=${viewerTag(nonce, "user:dev")}`)).json.viewer, viewerTag(nonce, "user:dev"));
    assert.equal((await getMd(`n=${nonce}&v=${viewerTag(nonce, "bob")}`)).json.code, "other_viewer");
    assert.equal((await getMd("offset=0", { "sec-fetch-site": "cross-site" })).status, 403);
    assert.deepEqual(Object.keys(markdown).filter((k) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(k)), ["GET"]);

    assert.equal((await post({ action: "delete", id: entry.id })).status, 200);
    assert.equal((await get(`id=${entry.id}`)).status, 404);
    assert.equal(await storedMd(), undefined, "deleting the entry deletes its file");
    assert.equal((await getMd(`id=${entry.id}`)).status, 404);
    assert.equal((await save(entry, "update")).status, 404, "an edit does not bring back a deleted entry");
    console.log("ok history save, edit, viewer scope and delete");
  }

  await (await import("./audit-decoupe-server")).auditDecoupeServer();
  await (await import("./audit-storage-server")).auditStorageServer();
  await (await import("./audit-resume-server")).auditResumeServer();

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
