/** /api/decoupe checks through the real handler: waveform, cuts in every format, caps and ownership. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADPCM_HEADER_BYTES, decodeAdpcm, readAdpcmHeader } from "../src/lib/adpcm";
import { CLIENT_UPLOAD_BYTES, GATEWAY_MAX_BYTES, MAX_AUDIO_SECONDS } from "../src/lib/audio-limits";
import { planFor } from "../src/lib/cut-ffmpeg";
import { CUT_DESKTOP_EXPORT_BYTES, CUT_MAX_OUTPUT_BYTES, CUT_MOBILE_EXPORT_BYTES, CUT_READ_BYTES, decodeFrame, type CutProgress, type CutSourceInfo } from "../src/lib/cut-plan";
import { bundledFfmpegPath } from "../src/lib/ffmpeg-normalize";
import { setStagedFallback, setWholeCopyLimit } from "../src/lib/staged-source";

const ff = bundledFfmpegPath();

export async function auditDecoupeServer() {
  const { POST } = await import("../src/app/api/decoupe/route");
  const store = await import("../src/lib/cut-store");
  const { stageAudioChunk, readStagedAudio, clearStagedAudio } = await import("../src/lib/server-mp3-pipeline");
  const { startBudget } = await import("../src/lib/request-budget");
  const { sql } = await import("../src/lib/db");

  const call = async (fields: Record<string, string | number>, audio?: Uint8Array) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    if (audio) form.append("audio", new Blob([audio as BlobPart]), "c.bin");
    const res = await POST(new Request("http://local/api/decoupe", { method: "POST", body: form }));
    assert.notEqual(res.status, 502);
    if (res.headers.get("content-type") === "application/octet-stream") {
      const raw = await res.arrayBuffer();
      assert.ok(raw.byteLength < GATEWAY_MAX_BYTES / 2, "download responses stay well under the gateway cap");
      const f = decodeFrame<CutProgress>(raw)!;
      assert.ok(f.body.length <= CUT_READ_BYTES);
      return { status: res.status, json: f.head as CutProgress & Record<string, never>, body: Buffer.from(f.body) };
    }
    return { status: res.status, json: await res.json(), body: Buffer.alloc(0) };
  };

  let n = 0;
  const open = async (bytes: Uint8Array, name: string) => {
    const uploadId = `cutaudit_${Date.now()}_${n++}`;
    const total = Math.ceil(bytes.length / CLIENT_UPLOAD_BYTES);
    for (let i = 0; i < total; i++) {
      const r = await call({ phase: "stage", uploadId, chunkIndex: i, chunkTotal: total, name }, bytes.subarray(i * CLIENT_UPLOAD_BYTES, (i + 1) * CLIENT_UPLOAD_BYTES));
      assert.equal(r.status, 200);
    }
    let r = await call({ phase: "analyze", uploadId, step: 0 });
    while (r.status === 200 && !r.json.done) r = await call({ phase: "analyze", uploadId, step: r.json.step });
    return { uploadId, r, info: r.json.info as CutSourceInfo };
  };
  const cut = async (uploadId: string, startMs: number, endMs: number, format: string, careful = 0, extra: Record<string, number> = {}) => {
    const base = { uploadId, cutId: `piece_${Date.now()}_${n++}` };
    const fields = { ...base, phase: "cut", startMs, endMs, format, careful, ...extra };
    let r = await call({ ...fields, step: 0 });
    while (r.status === 200 && !r.json.done) r = await call({ ...fields, step: r.json.step });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const parts: Buffer[] = [r.body];
    for (let off = r.body.length; off < r.json.size; ) {
      const more = await call({ ...base, phase: "read", offset: off });
      assert.equal(more.status, 200);
      parts.push(more.body);
      off += more.body.length;
    }
    const data = Buffer.concat(parts);
    assert.equal(data.length, r.json.size);
    return { ...r.json, bytes: Buffer.concat([Buffer.from(r.json.header ?? "", "base64"), data]) };
  };

  /** A piece fetched while it is cut; returns the most output the database held. */
  const streamed = async (uploadId: string, startMs: number, endMs: number, format: string) => {
    const base = { uploadId, cutId: `piece_${Date.now()}_${n++}` };
    const fields = { ...base, phase: "cut", startMs, endMs, format, careful: 1, stream: 1 };
    const parts: Buffer[] = [];
    let have = 0;
    let most = 0;
    let rounds = 0;
    for (let step = 0; ; rounds++) {
      const r = await call({ ...fields, step, have });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.ok(r.json.ready !== undefined && !r.body.length, "streamed");
      const [held] = await sql<{ n: string }>(`select coalesce(sum(octet_length(bytes)), 0)::bigint as n from audio_stage_parts where upload_id = $1 and chunk_index >= 200000`, [uploadId]);
      most = Math.max(most, Number(held!.n));
      if (!r.json.done && rounds === 0) {
        const again = await call({ ...fields, step, have });
        assert.equal(again.json.ready, r.json.ready, "a retried step is idempotent");
      }
      while (have < r.json.ready) {
        const more = await call({ ...base, phase: "read", offset: have });
        assert.equal(more.status, 200);
        parts.push(more.body);
        have += more.body.length;
      }
      if (r.json.done) {
        assert.equal(have, r.json.size);
        if (rounds) assert.equal((await call({ ...base, phase: "read", offset: 0 })).json.code, "restart");
        return { bytes: Buffer.concat([Buffer.from(r.json.header ?? "", "base64"), ...parts]), most, rounds, ext: r.json.ext };
      }
      step = r.json.step;
    }
  };

  const dir = mkdtempSync(join(tmpdir(), "audit-decoupe-"));
  const make = (name: string, args: string[], sec: number) => {
    const out = join(dir, name);
    // Quiet first half, loud second half.
    execFileSync(ff, ["-y", "-f", "lavfi", "-i", `aevalsrc='(if(lt(t,${sec / 2}),0.05,0.8))*sin(2*PI*300*t)':d=${sec}:s=22050`, ...args, out], { stdio: "ignore" });
    return readFileSync(out);
  };
  const seconds = (bytes: Uint8Array, ext: string) => {
    const f = join(dir, `probe.${ext}`);
    writeFileSync(f, bytes);
    return execFileSync(ff, ["-v", "error", "-i", f, "-ac", "1", "-ar", "8000", "-f", "s16le", "-"], { maxBuffer: 64 << 20 }).length / 16000;
  };
  const near = (got: number, want: number, tol: number, what: string) => assert.ok(Math.abs(got - want) <= tol, `${what}: ${got} s, expected ${want} s`);

  try {
    const formats: [string, string[], string][] = [
      ["a.mp3", ["-b:a", "64k"], "mp3"],
      ["a.wav", [], "wav"],
      ["b.wav", ["-c:a", "pcm_s24le", "-ac", "2"], "wav"],
      ["a.m4a", ["-c:a", "aac"], "m4a"],
      ["a.aac", ["-c:a", "aac"], "m4a"],
      ["alac.m4a", ["-c:a", "alac"], "m4a"],
      ["a.ogg", ["-c:a", "libvorbis"], "ogg"],
      ["a.opus", ["-c:a", "libopus"], "opus"],
      ["a.webm", ["-c:a", "libopus"], "webm"],
      ["a.flac", [], "flac"],
      ["a.aiff", [], "aiff"],
      ["a.caf", [], "caf"],
      ["a.wma", ["-c:a", "wmav2"], "wma"],
      ["a.amr", ["-c:a", "libopencore_amrnb", "-ar", "8000"], "mp3"],
    ];
    for (const [name, args, ext] of formats) {
      const { uploadId, r, info } = await open(make(name, args, 20), name);
      assert.equal(r.status, 200, `${name} ${JSON.stringify(r.json)}`);
      near(info.durationMs / 1000, 20, 0.2, name);
      assert.equal(info.originalExt, ext, name);
      assert.equal(info.keepsOriginal, !name.endsWith(".amr"));
      const peaks = (await call({ phase: "peaks", uploadId, offset: 0 })).body;
      assert.equal(peaks.length, info.peakCount);
      assert.ok(peaks[15 * info.peaksPerSec]! > 2 * peaks[5 * info.peaksPerSec]!, `${name} waveform follows loudness`);
      const edges = [0, 4300, 11700, info.durationMs];
      for (let i = 0; i < 3; i++) {
        const out = await cut(uploadId, edges[i]!, edges[i + 1]!, "original");
        assert.equal(out.ext, ext, name);
        near(seconds(out.bytes, ext), (edges[i + 1]! - edges[i]!) / 1000, 0.25, `${name} piece ${i + 1}`);
      }
      await call({ phase: "done", uploadId });
      console.log(`ok decoupe ${name} → ${ext}`);
    }

    // PCM WAV pieces are read straight from the uploaded samples.
    const src = make("d.wav", [], 30);
    const d = await open(src, "d.wav");
    const mid = await cut(d.uploadId, 7_000, 19_000, "original");
    const at = src.indexOf("data") + 8;
    assert.ok(mid.bytes.subarray(44).equals(src.subarray(at + 7 * 44100, at + 19 * 44100)));
    await call({ phase: "done", uploadId: d.uploadId });

    // Long conversions run in several windows and still add up.
    const { uploadId, info } = await open(make("long.m4a", ["-c:a", "aac", "-b:a", "32k"], 400), "long.m4a");
    near(info.durationMs / 1000, 400, 0.2, "long");
    const peaks = (await call({ phase: "peaks", uploadId, offset: 0 })).body;
    assert.equal(peaks.length, info.peakCount);
    assert.ok(peaks[350 * info.peaksPerSec]! > 2 * peaks[100 * info.peaksPerSec]!);
    near(seconds((await cut(uploadId, 10_000, 110_000, "mp3", 1)).bytes, "mp3"), 100, 0.2, "chunked mp3");
    near(seconds((await cut(uploadId, 10_000, 160_000, "wav", 1)).bytes, "wav"), 150, 0.01, "chunked wav");
    const imp = (await cut(uploadId, 5_000, 395_000, "import", 1)).bytes;
    const samples = readAdpcmHeader(imp)!;
    near(samples / 16000, 390, 0.01, "import piece");
    assert.ok(decodeAdpcm(imp.subarray(ADPCM_HEADER_BYTES)).length >= samples * 2);
    near(seconds((await call({ phase: "preview", uploadId, startMs: 100_000 })).body, "mp3"), 36, 0.2, "preview");
    assert.equal((await call({ phase: "peaks", uploadId, offset: 0, len: 4096 })).body.length, 4096);
    // A piece of a longer export is sized so that the whole export fits.
    const fitted = await cut(uploadId, 0, 20_000, "wav", 0, { spanMs: 400_000, maxBytes: 16 * 1024 * 1024 });
    assert.ok(fitted.note && (fitted.size / 20) * 400 <= 16 * 1024 * 1024);
    const stereo = { container: "mov", codec: "aac", rate: 48000, channels: 2, bits: 32, kbps: 256, guessSec: 7200 };
    const fit = { seconds: MAX_AUDIO_SECONDS, bytes: CUT_MOBILE_EXPORT_BYTES };
    const mp3 = planFor("mp3", stereo, "a.m4a", 600, fit);
    assert.ok(mp3.kind === "mp3" && (mp3.kbps * 125 * fit.seconds) <= fit.bytes);
    const wav = planFor("wav", stereo, "a.m4a", 600, { ...fit, seconds: 7200 });
    assert.ok(wav.kind === "pcm" && wav.rate * wav.channels * 2 * 7200 <= fit.bytes);
    const endless = planFor("wav", stereo, "a.m4a", MAX_AUDIO_SECONDS, fit);
    assert.ok(endless.kind === "mp3" && endless.note && endless.kbps * 125 * fit.seconds <= fit.bytes);
    // An hour of stereo WAV now leaves a computer at full quality.
    const hour = planFor("wav", stereo, "a.m4a", 3600, { seconds: 3600, bytes: CUT_DESKTOP_EXPORT_BYTES });
    assert.ok(hour.kind === "pcm" && !hour.note && 3600 * hour.rate * hour.channels * 2 <= CUT_MAX_OUTPUT_BYTES);

    assert.equal((await call({ phase: "cut", uploadId, cutId: "piece_bad_1", startMs: 5000, endMs: 4000, format: "mp3" })).status, 400);
    assert.equal((await call({ phase: "cut", uploadId, cutId: "piece_bad_1", startMs: 0, endMs: 4000, format: "exe" })).status, 400);
    assert.equal((await call({ phase: "read", uploadId, cutId: "piece_other", offset: 0 })).status, 409);
    await assert.rejects(store.analyzeCutSource("bob", uploadId, 0, startBudget()), /plus sur le serveur/);
    await assert.rejects(readStagedAudio("user:dev", uploadId), /incomplet|expiré/);
    await call({ phase: "done", uploadId });
    assert.equal((await call({ phase: "peaks", uploadId, offset: 0 })).json.code, "expired");

    // Cutting sessions leave imports alone.
    await stageAudioChunk({ sub: "alice", uploadId: "import_keep_1", chunkIndex: 0, chunkTotal: 1, bytes: new Uint8Array([1]) });
    for (const i of [1, 2, 3]) await store.stageCutSlice("alice", `cut_alice_${i}`, 0, 1, new Uint8Array([1]), "x");
    assert.equal((await readStagedAudio("alice", "import_keep_1")).bytes.length, 1);
    assert.equal(await store.touchCutSession("alice", "cut_alice_1"), false);
    await clearStagedAudio("alice", "import_keep_1");

    assert.equal((await open(Buffer.from("not audio at all ".repeat(100)), "x.mp3")).r.status, 422);
    assert.equal((await open(Buffer.from("ffconcat version 1.0\nfile '/etc/hostname'\n"), "x.mp3")).r.status, 422);
    // Large files are read in place and large pieces are built in windows.
    setWholeCopyLimit(0);
    try {
      assert.equal((await open(Buffer.from("ffconcat version 1.0\nfile 'http://127.0.0.1/'\n"), "x.mp3")).r.status, 422);
      const big: [string, string[], string, string][] = [
        ["g.mp3", ["-b:a", "32k"], "mp3", "mp3"],
        ["g.m4a", ["-c:a", "aac", "-b:a", "32k"], "m4a", "aac"],
        ["g.aac", ["-c:a", "aac", "-b:a", "32k"], "m4a", "aac"],
        ["g.flac", ["-ar", "8000"], "flac", "flac"],
        ["g.aiff", ["-ar", "8000"], "aiff", "wav"],
        ["g.ogg", ["-c:a", "libvorbis"], "ogg", "mp3"],
      ];
      for (const [name, args, whole, windowed] of big) {
        store.setOnePassBytes(undefined);
        const g = await open(make(name, args, 700), name);
        assert.equal(g.r.status, 200, `${name} ${JSON.stringify(g.r.json)}`);
        near(g.info.durationMs / 1000, 700, 0.5, name);
        const pk = (await call({ phase: "peaks", uploadId: g.uploadId, offset: 0 })).body;
        assert.ok(pk[650 * g.info.peaksPerSec]! > 2 * pk[320 * g.info.peaksPerSec]!, `${name} waveform in place`);
        const small = await cut(g.uploadId, 400_000, 420_000, "original");
        assert.equal(small.ext, whole, name);
        near(seconds(small.bytes, whole), 20, 0.3, `${name} in place`);
        near(seconds((await cut(g.uploadId, 400_000, 430_000, "wav")).bytes, "wav"), 30, 0.05, `${name} wav in place`);
        near(seconds((await call({ phase: "preview", uploadId: g.uploadId, startMs: 500_000 })).body, "mp3"), 36, 0.2, `${name} preview in place`);
        store.setOnePassBytes(1);
        const out = await cut(g.uploadId, 20_000, name.endsWith("ogg") ? 80_000 : 680_000, "original", 1);
        assert.equal(out.ext, windowed, name);
        near(seconds(out.bytes, windowed), name.endsWith("ogg") ? 60 : 660, 1, `${name} in windows`);
        await call({ phase: "done", uploadId: g.uploadId });
        console.log(`ok decoupe ${name} read in place → ${windowed}`);
      }
    } finally {
      setWholeCopyLimit(undefined);
      store.setOnePassBytes(undefined);
    }

    // Large exports pass through the database a stretch at a time.
    {
      const g = await open(make("st.mp3", ["-b:a", "64k"], 400), "st.mp3");
      const whole = await cut(g.uploadId, 10_000, 390_000, "wav", 1);
      const copied = await cut(g.uploadId, 10_000, 390_000, "original", 1);
      store.setStreamBytes(1024 * 1024);
      try {
        const w = await streamed(g.uploadId, 10_000, 390_000, "wav");
        assert.ok(w.rounds > 2 && w.most < whole.size / 2, `held ${w.most} of ${whole.size}`);
        assert.ok(w.bytes.equals(whole.bytes), "same WAV when streamed");
        const c = await streamed(g.uploadId, 10_000, 390_000, "original");
        assert.ok(c.rounds > 0 && c.bytes.equals(copied.bytes), "same copy when streamed");
      } finally {
        store.setStreamBytes(undefined);
      }
      await call({ phase: "done", uploadId: g.uploadId });
      console.log("ok decoupe streamed exports");
    }

    // The same without a loopback server.
    setWholeCopyLimit(0);
    setStagedFallback(true);
    try {
      for (const [name, args, ext] of [["nf.mp3", ["-b:a", "32k"], "mp3"], ["nf.m4a", ["-c:a", "aac", "-b:a", "32k"], "m4a"]] as const) {
        const g = await open(make(name, [...args], 400), name);
        assert.equal(g.r.status, 200, `${name} ${JSON.stringify(g.r.json)}`);
        near(g.info.durationMs / 1000, 400, 0.5, name);
        const pk = (await call({ phase: "peaks", uploadId: g.uploadId, offset: 0 })).body;
        assert.ok(pk[350 * g.info.peaksPerSec]! > 2 * pk[100 * g.info.peaksPerSec]!, `${name} waveform`);
        near(seconds((await cut(g.uploadId, 300_000, 320_000, "original")).bytes, ext), 20, 0.3, `${name} from a temporary file`);
        near(seconds((await cut(g.uploadId, 300_000, g.info.durationMs, "wav")).bytes, "wav"), g.info.durationMs / 1000 - 300, 0.1, `${name} wav`);
        near(seconds((await call({ phase: "preview", uploadId: g.uploadId, startMs: 320_000 })).body, "mp3"), 36, 0.2, `${name} preview`);
        await call({ phase: "done", uploadId: g.uploadId });
      }
      setStagedFallback(true, 1000);
      const tight = await open(readFileSync(join(dir, "nf.m4a")), "nf.m4a");
      assert.equal(tight.r.json.code, "no_disk");
      console.log("ok decoupe large files without a loopback server");
    } finally {
      setStagedFallback(false);
      setWholeCopyLimit(undefined);
    }

    // A FLAC header announcing more than the limit is refused before decoding.
    const long = Buffer.from(make("h.flac", [], 2));
    long.writeUInt32BE(MAX_AUDIO_SECONDS * 22050 + 3600 * 22050, 22);
    const refused = (await open(long, "h.flac")).r;
    assert.equal(refused.status, 422);
    assert.match(refused.json.error, /trop long/);
    console.log("ok decoupe long conversions, import piece, preview, ownership and refusals");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
