/**
 * Client path checks: slicing for every format, no Web Audio, gateway budget,
 * response parsing and stitching.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { bundledFfmpegPath } from "../src/lib/ffmpeg-normalize";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ADPCM_HEADER_BYTES, decodeAdpcm, readAdpcmHeader } from "../src/lib/adpcm";
import { AuthSessionError, signInPath } from "../src/lib/api-fetch";
import { sniffAudioExt } from "../src/lib/audio-file";
import { CLIENT_UPLOAD_BYTES, GATEWAY_MAX_BYTES, STAGE_SLICE_LIMIT, STAGE_TOTAL_BYTES } from "../src/lib/audio-limits";
import { prepareClientWhisperParts } from "../src/lib/client-audio-chunk";
import { diarizeServerMp3Parts, stitchPieces } from "../src/lib/diarize-chunks";
import { GatewayError, readJsonResponse } from "../src/lib/http-json";
import { isTransientNetworkError } from "../src/lib/transient-network";
import { parseWavInfo } from "../src/lib/wav-split";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ff = bundledFfmpegPath();

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
  );
}

async function main() {
  for (const f of sources(join(root, "src"))) {
    assert.doesNotMatch(readFileSync(f, "utf8"), /AudioContext|decodeAudioData/, `${f} uses Web Audio`);
  }
  const app = readFileSync(join(root, "src/components/DiarizeApp.tsx"), "utf8");
  assert.match(app, /lockOpenAi: isMobile/);
  assert.match(app, /isMobile \? openaiUp/);
  const hook = readFileSync(join(root, "src/lib/use-diarize.ts"), "utf8");
  assert.match(hook, /effectiveEngine: Engine = lockOpenAi \? "openai"/);
  const openai = readFileSync(join(root, "src/lib/openai.ts"), "utf8");
  assert.doesNotMatch(openai, /^\s*prompt:/m);
  assert.ok(STAGE_SLICE_LIMIT * CLIENT_UPLOAD_BYTES >= STAGE_TOTAL_BYTES);
  console.log("ok no Web Audio anywhere, /mobile OpenAI-only, no OpenAI prompt");

  const dir = mkdtempSync(join(tmpdir(), "audit-client-"));
  try {
    const make = (name: string, args: string[], sec = 20) => {
      const out = join(dir, name);
      execFileSync(ff, ["-y", "-f", "lavfi", "-i", `sine=frequency=300:duration=${sec}`, ...args, out], { stdio: "ignore" });
      return readFileSync(out);
    };
    const cases: [string, string, string[], string][] = [
      ["a.mp3", "audio/mpeg", ["-b:a", "128k"], "mp3"],
      ["a.m4a", "audio/mp4", ["-c:a", "aac", "-b:a", "128k"], "m4a"],
      ["a.aac", "audio/aac", ["-c:a", "aac", "-b:a", "128k"], "aac"],
      ["a.flac", "audio/flac", ["-ar", "44100"], "flac"],
      ["a.caf", "audio/x-caf", ["-ar", "44100"], "caf"],
      ["a.aiff", "audio/aiff", ["-ar", "44100"], "aiff"],
      ["a.ogg", "audio/ogg", ["-c:a", "libvorbis"], "ogg"],
    ];
    for (const [name, mime, args, ext] of cases) {
      const bytes = make(name, args);
      assert.equal(sniffAudioExt(bytes), ext, name);
      for (const [n, m] of [[name, mime], ["Enregistrement", "application/octet-stream"]]) {
        const ticks: number[] = [];
        const r = await prepareClientWhisperParts(new File([bytes], n!, { type: m }), n, {
          onProgress: (p) => ticks.push(p.index),
        });
        assert.equal(r.method, "server-mp3");
        assert.equal(ticks.length, r.parts.length);
        for (const p of r.parts) assert.ok(p.size <= CLIENT_UPLOAD_BYTES && p.size < GATEWAY_MAX_BYTES);
        const joined = Buffer.from(await new Blob(r.parts).arrayBuffer());
        assert.ok(joined.equals(bytes), `${name} round trip`);
      }
      console.log(`ok ${name}: ${Math.ceil(bytes.length / CLIENT_UPLOAD_BYTES)} slice(s)`);
    }

    for (const [codec, rate, ch] of [["pcm_s16le", 44100, 2], ["pcm_s24le", 48000, 2], ["pcm_f32le", 22050, 1], ["pcm_u8", 8000, 1], ["pcm_s16le", 16000, 1]] as const) {
      const bytes = make(`w.wav`, ["-c:a", codec, "-ar", String(rate), "-ac", String(ch)], 30);
      const r = await prepareClientWhisperParts(new File([bytes], "w.wav", { type: "audio/wav" }), "w.wav");
      const joined = new Uint8Array(await new Blob(r.parts).arrayBuffer());
      const info = parseWavInfo(joined)!;
      assert.equal(info.sampleRate, 16000);
      assert.equal(info.channels, 1);
      assert.equal(info.bitsPerSample, 4);
      const samples = readAdpcmHeader(joined)!;
      assert.ok(decodeAdpcm(joined.subarray(ADPCM_HEADER_BYTES)).length >= samples * 2);
      const sec = samples / 16000;
      assert.ok(Math.abs(sec - 30) < 0.05, `${codec} duration ${sec}`);
      for (const p of r.parts) assert.ok(p.size <= CLIENT_UPLOAD_BYTES);
      console.log(`ok wav ${codec} ${rate}Hz ${ch}ch → 16 kHz mono ADPCM ${sec.toFixed(2)}s in ${r.parts.length} slices`);
    }

    const longWav = make("long.wav", ["-c:a", "pcm_s16le", "-ar", "16000", "-ac", "1"], 11 * 60);
    const r = await prepareClientWhisperParts(new File([longWav], "long.wav"), "long.wav");
    const joined = new Uint8Array(await new Blob(r.parts).arrayBuffer());
    assert.equal(readAdpcmHeader(joined), 660 * 16000);
    assert.ok(joined.length < longWav.length / 3.5);
    for (const p of r.parts) assert.ok(p.size <= CLIENT_UPLOAD_BYTES);
    console.log(`ok 11 min WAV → ADPCM ${Math.round(joined.length / 1024)} KiB`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const html = (status: number, body: string) => new Response(body, { status, headers: { "content-type": "text/html" } });
  await assert.rejects(readJsonResponse(html(502, "<html><body>Bad gateway</body></html>"), "x"), (e) => e instanceof GatewayError && isTransientNetworkError(e));
  await assert.rejects(readJsonResponse(new Response("upstream", { status: 502 }), "x"), (e) => e instanceof GatewayError && isTransientNetworkError(e));
  await assert.rejects(readJsonResponse(new Response("", { status: 413 }), "x"), (e) => e instanceof GatewayError && e.status === 413);
  await assert.rejects(readJsonResponse(html(200, '<html><a href="/__cursor/sign-in?return_to=%2F">Open this app</a></html>'), "x"), (e) => e instanceof AuthSessionError && !isTransientNetworkError(e));
  await assert.rejects(readJsonResponse(new Response('{"error":"sign_in_required"}', { status: 401 }), "x"), AuthSessionError);
  assert.equal(signInPath("/desktop"), "/__cursor/sign-in?return_to=%2Fdesktop");
  console.log("ok gateway pages are retryable, sign-in pages are session errors");

  const stitched = stitchPieces([
    { offset: 0, length: 30, raw: [{ speaker: "S1", text: "un", start: 1, end: 3 }, { speaker: "S1", text: "deux", start: 29.2, end: 30 }] },
    { offset: 28, length: 30, raw: [{ speaker: "S1", text: "deux", start: 1.2, end: 2 }, { speaker: "S2", text: "trois", start: 5, end: 6 }] },
  ]);
  assert.deepEqual(stitched.map((s) => s.text), ["un", "deux", "trois"]);
  const crossing = stitchPieces([
    { offset: 0, length: 30, raw: [
      { speaker: "S1", text: "Pensez vous pouvoir le garder la semaine prochaine?", start: 23.95, end: 25.85 },
      { speaker: "S2", text: 'Je crois que oui." J\'éteins mon téléphone.', start: 27.41, end: 29.91 },
    ] },
    { offset: 28, length: 8.1, raw: [
      { speaker: "S2", text: 'Que oui!" J\'éteins mon téléphone plus tôt le soir et je lis quelques pages avant de dormir.', start: 0, end: 5.15 },
      { speaker: "S2", text: "Cela m'aide vraiment à me détendre.", start: 5.8, end: 7.35 },
    ] },
  ]).map((s) => s.text).join(" ");
  assert.equal(crossing.match(/éteins/g)?.length, 1, crossing);
  assert.match(crossing, /Je crois que oui.*J'éteins mon téléphone plus tôt le soir/);
  const unmatched = stitchPieces([
    { offset: 0, length: 30, raw: [{ speaker: "S1", text: "alpha beta gamma delta", start: 27, end: 30 }] },
    { offset: 28, length: 30, raw: [{ speaker: "S1", text: "un deux trois quatre cinq six", start: 0, end: 6 }] },
  ]).map((s) => s.text).join(" ");
  assert.equal(unmatched, "alpha beta gamma deux trois quatre cinq six");
  console.log("ok overlap stitching");

  // A failed import stops its other requests and names the failing step.
  const realFetch = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const form = init!.body as FormData;
    const phase = String(form.get("phase"));
    const i = Number(form.get("chunkIndex"));
    seen.push(`${phase}:${i}`);
    if (phase === "run") return Response.json({ ok: true, prepared: true, partCount: 6 });
    if (phase !== "part") return Response.json({ ok: true });
    if (i < 2) return Response.json({ ok: true, offsetSec: i * 40, lengthSec: 40, raw: [] });
    if (i === 2) return Response.json({ error: "Échec.", retryable: false }, { status: 500 });
    await new Promise((r) => setTimeout(r, 50));
    return Response.json({ error: "Occupé.", retryable: true }, { status: 503 });
  }) as typeof fetch;
  const messages: string[] = [];
  await assert.rejects(
    diarizeServerMp3Parts({ parts: [new File(["x"], "a")], title: "t", engine: "openai", onProgress: (m) => messages.push(m) }),
    /Échec\. \[transcription 3\/6 · HTTP 500\]/,
  );
  const after = [messages.length, seen.length];
  await new Promise((r) => setTimeout(r, 1_500));
  assert.deepEqual([messages.length, seen.length], after, "nothing runs after a failed import");
  globalThis.fetch = realFetch;
  console.log("ok a failed import stops its other requests and names the step");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
