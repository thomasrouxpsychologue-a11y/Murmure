/**
 * INT-51: Plaud/iPhone containers through the SAME server path as live:
 * opaque slice reassembly → normalizeToPcmWav16k → OpenAI diarize (if key).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { bundledFfmpegPath } from "../src/lib/ffmpeg-normalize";
import { join } from "node:path";
import { CLIENT_UPLOAD_BYTES } from "../src/lib/audio-limits";
import { normalizeToPcmWav16k } from "../src/lib/ffmpeg-normalize";
import { whisperTranscribeDiarized } from "../src/lib/openai";

function ffmpegBin(): string {
  return bundledFfmpegPath();
}

function make(ff: string, dir: string, name: string, args: string[]): Uint8Array {
  const out = join(dir, name);
  execFileSync(ff, ["-y", ...args, out], { stdio: "pipe", timeout: 60_000 });
  return new Uint8Array(readFileSync(out));
}

function opaqueReassemble(bytes: Uint8Array): Uint8Array {
  const budget = CLIENT_UPLOAD_BYTES;
  const parts: Uint8Array[] = [];
  for (let off = 0; off < bytes.length; off += budget) {
    parts.push(bytes.subarray(off, Math.min(bytes.length, off + budget)));
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function check(
  label: string,
  bytes: Uint8Array,
  filename: string,
): Promise<{ label: string; ok: boolean; why: string }> {
  const reassembled = opaqueReassemble(bytes);
  assert.equal(reassembled.length, bytes.length, `${label} reassembly`);
  let converted;
  try {
    converted = await normalizeToPcmWav16k(reassembled, filename);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    console.log(`FAIL ${label} ffmpeg: ${why}`);
    return { label, ok: false, why: `ffmpeg: ${why}` };
  }
  if (!converted) {
    console.log(`FAIL ${label} ffmpeg: null (binary missing?)`);
    return { label, ok: false, why: "ffmpeg null" };
  }
  if (converted.bytes.length < 1000) {
    console.log(`FAIL ${label} empty WAV ${converted.bytes.length}`);
    return { label, ok: false, why: `empty WAV ${converted.bytes.length}` };
  }
  const key = (process.env.OPENAI_API_KEY || "").trim().replace(/^["']+|["']+$/g, "");
  if (!key) {
    console.log(`ok ${label} ffmpeg→${converted.bytes.length}B WAV (OpenAI skipped, no key)`);
    return { label, ok: true, why: "ffmpeg ok, openai skipped" };
  }
  const file = new File([converted.bytes as BlobPart], converted.filename, {
    type: converted.mime,
  });
  try {
    const { text, segments } = await whisperTranscribeDiarized(file);
    console.log(
      `ok ${label} OpenAI ${segments.length} segs text=${JSON.stringify((text || "").slice(0, 40))}`,
    );
    return { label, ok: true, why: `openai ${segments.length} segs` };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    console.log(`FAIL ${label} OpenAI: ${why}`);
    return { label, ok: false, why: `openai: ${why}` };
  }
}

async function main() {
  const ff = ffmpegBin();
  const dir = mkdtempSync(join(tmpdir(), "prove-plaud-fmt-"));
  const results: Awaited<ReturnType<typeof check>>[] = [];
  try {
    const wav = make(ff, dir, "plaud.wav", [
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:duration=8",
      "-ac",
      "1",
      "-ar",
      "44100",
      "-c:a",
      "pcm_s16le",
    ]);
    results.push(await check("wav-44k", wav, "session.wav"));

    const mp3 = make(ff, dir, "plaud.mp3", [
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:duration=12",
      "-ac",
      "1",
      "-ar",
      "44100",
      "-b:a",
      "128k",
      "-f",
      "mp3",
    ]);
    results.push(await check("mp3", mp3, "Plaud-Note.mp3"));
    results.push(
      await check("mp3-opaque-mime", mp3, "Enregistrement"),
    );

    const m4a = make(ff, dir, "plaud.m4a", [
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=12",
      "-ac",
      "1",
      "-ar",
      "44100",
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      "-f",
      "ipod",
    ]);
    const aac = make(ff, dir, "plaud.aac", ["-f", "lavfi", "-i", "sine=frequency=440:duration=8", "-ac", "1", "-c:a", "aac"]);
    results.push(await check("aac-adts", aac, "voice.aac"));
    results.push(await check("m4a-aac", m4a, "voice.m4a"));
    results.push(
      await check("m4a-no-ext", m4a, "voice memo"),
    );

    let caf: Uint8Array | null = null;
    try {
      caf = make(ff, dir, "plaud.caf", [
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=500:duration=8",
        "-ac",
        "1",
        "-ar",
        "44100",
        "-f",
        "caf",
      ]);
    } catch (err) {
      const why = err instanceof Error ? err.message.slice(0, 200) : String(err);
      console.log(`FAIL caf encode (ffmpeg cannot write caf?): ${why}`);
      results.push({ label: "caf", ok: false, why: `encode: ${why}` });
    }
    if (caf) {
      results.push(await check("caf", caf, "recording.caf"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log("\nFORMAT_MATRIX");
  for (const r of results) {
    console.log(`${r.ok ? "PASS" : "FAIL"}\t${r.label}\t${r.why}`);
  }
  if (failed.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
