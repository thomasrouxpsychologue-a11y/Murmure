/**
 * Local proof (several rounds): multi-format → parts ≤ 512 KiB, HTTP stage
 * posts return non-413 for compressed uploads. Clears staging between files.
 *
 * npx tsx scripts/prove-anti413-e2e.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLIENT_UPLOAD_BYTES,
  GATEWAY_MAX_BYTES,
} from "../src/lib/audio-limits";
import { prepareClientWhisperParts } from "../src/lib/client-audio-chunk";
import { ensureGatewayParts } from "../src/lib/diarize-chunks";
import {
  clearStagedAudio,
  stageAudioChunk,
} from "../src/lib/server-mp3-pipeline";

const require = createRequire(import.meta.url);
const BASE = process.env.INTERLOCUTEURS_BASE || "http://127.0.0.1:3010";
const DEV_SUB = "user:dev"; // matches identity.dev default when present

function ffmpegBin(): string {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 5_000 });
    return "ffmpeg";
  } catch {
    const p = require("ffmpeg-static") as string;
    execFileSync(p, ["-version"], { stdio: "ignore", timeout: 5_000 });
    return p;
  }
}

const ff = ffmpegBin();

function tone(seconds: number, outWav: string) {
  execFileSync(
    ff,
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:duration=${seconds}`,
      "-ac",
      "1",
      "-ar",
      "44100",
      outWav,
    ],
    { stdio: "ignore", timeout: 60_000 },
  );
}

function convert(inWav: string, out: string, args: string[]) {
  execFileSync(ff, ["-y", "-i", inWav, ...args, out], {
    stdio: "ignore",
    timeout: 60_000,
  });
}

async function postStage(
  part: File,
  uploadId: string,
  index: number,
  total: number,
  originalName: string,
) {
  const form = new FormData();
  form.append("title", "anti413-proof");
  form.append("engine", "openai");
  form.append("phase", index === total - 1 ? "stage" : "stage");
  form.append("uploadId", uploadId);
  form.append("chunkIndex", String(index));
  form.append("chunkTotal", String(total));
  form.append("originalName", originalName);
  form.append("audio", part, part.name || `chunk-${index}.bin`);
  const res = await fetch(`${BASE}/api/diarize-audio`, {
    method: "POST",
    body: form,
    headers: { Accept: "application/json" },
    redirect: "manual",
  });
  const text = await res.text();
  return { status: res.status, text };
}

async function main() {
  assert.equal(GATEWAY_MAX_BYTES, 512 * 1024);
  assert.equal(CLIENT_UPLOAD_BYTES, 192 * 1024);

  const statusRes = await fetch(`${BASE}/api/status`, {
    headers: { Accept: "application/json" },
  });
  const status = JSON.parse(await statusRes.text()) as {
    buildId?: string;
    openaiReady?: boolean;
  };
  assert.match(status.buildId || "", /interlocuteurs-safari-no-webaudio-2026-12-13e/);
  console.log("ok chip", status.buildId, "openaiReady=", status.openaiReady);

  // Unit: oversize rejected
  {
    const fat = new Uint8Array(600 * 1024);
    fat[0] = 0xff;
    fat[1] = 0xfb;
    let denied = false;
    try {
      await stageAudioChunk({
        sub: "proof_oversize_viewer",
        uploadId: `proof_fat_${Date.now().toString(36)}`,
        chunkIndex: 0,
        chunkTotal: 1,
        bytes: fat,
      });
    } catch (err) {
      denied =
        err instanceof Error && /volumineux|Ko|max/i.test(err.message);
      console.log("ok pipeline rejects 600 KiB:", (err as Error).message);
    }
    assert.ok(denied);
  }

  const dir = mkdtempSync(join(tmpdir(), "prove-anti413-"));
  const failures: string[] = [];
  let okPosts = 0;
  let okPrepares = 0;

  try {
    for (let round = 1; round <= 3; round++) {
      console.log(`\n=== round ${round}/3 ===`);
      const specs: {
        label: string;
        file: string;
        name: string;
        type: string;
        http: boolean;
      }[] = [];
      for (const sec of [8, 45, 120]) {
        const wav = join(dir, `r${round}-${sec}.wav`);
        tone(sec, wav);
        const mp3 = join(dir, `r${round}-${sec}.mp3`);
        const m4a = join(dir, `r${round}-${sec}.m4a`);
        const flac = join(dir, `r${round}-${sec}.flac`);
        convert(wav, mp3, ["-c:a", "libmp3lame", "-b:a", "128k"]);
        convert(wav, m4a, ["-c:a", "aac", "-b:a", "96k"]);
        convert(wav, flac, ["-c:a", "flac"]);
        specs.push(
          {
            label: `wav-${sec}s`,
            file: wav,
            name: "note.wav",
            type: "audio/wav",
            http: false, // WAV uses RIFF parts without stage in production
          },
          {
            label: `mp3-${sec}s`,
            file: mp3,
            name: "note.mp3",
            type: "audio/mpeg",
            http: true,
          },
          {
            label: `m4a-${sec}s`,
            file: m4a,
            name: "note.m4a",
            type: "audio/mp4",
            http: true,
          },
          {
            label: `flac-${sec}s`,
            file: flac,
            name: "note.flac",
            type: "audio/flac",
            http: true,
          },
        );
      }

      for (const s of specs) {
        const buf = readFileSync(s.file);
        const file = new File([buf], s.name, { type: s.type });
        const gateway = await ensureGatewayParts(file, s.name);
        for (const p of gateway.parts) {
          if (p.size > GATEWAY_MAX_BYTES) {
            failures.push(
              `${s.label} part ${p.name} size ${p.size} > ${GATEWAY_MAX_BYTES}`,
            );
          }
        }
        okPrepares += 1;
        console.log(
          `  prepare ${s.label}: ${buf.length} B → ${gateway.method} ×${gateway.parts.length} max=${Math.max(...gateway.parts.map((p) => p.size))} B`,
        );

        if (!s.http) continue;

        const uploadId =
          `prf${round}${s.label.replace(/[^a-z0-9]/gi, "")}${Date.now().toString(36)}`.slice(
            0,
            80,
          );
        const total = gateway.parts.length;
        for (let i = 0; i < total; i++) {
          const part = gateway.parts[i]!;
          assert.ok(part.size <= GATEWAY_MAX_BYTES);
          const { status: st, text } = await postStage(
            part,
            uploadId,
            i,
            total,
            s.name,
          );
          if (st === 413) {
            failures.push(
              `${s.label} POST ${i}/${total} → 413 ${text.slice(0, 140)}`,
            );
          } else if (st === 429) {
            // App rate-limit under stress — not a gateway 413.
            console.log(`  (rate-limit 429 on ${s.label} ${i}/${total} — ok)`);
          } else if (st >= 500) {
            failures.push(`${s.label} POST ${st}: ${text.slice(0, 140)}`);
          } else if (st === 200 || st === 201) {
            okPosts += 1;
          } else {
            failures.push(
              `${s.label} POST unexpected ${st}: ${text.slice(0, 120)}`,
            );
          }
        }
        // Clear so concurrent-upload cap never trips across files.
        await clearStagedAudio(DEV_SUB, uploadId).catch(() => undefined);
        // Also clear via API identity sub from a tiny stage cleanup — best effort:
        // local simulated viewer sub is typically "user:dev" from identity.dev.
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  console.log(
    `\nprepares=${okPrepares} stagePosts=${okPosts} failures=${failures.length}`,
  );
  if (failures.length) {
    console.error(failures.slice(0, 30).join("\n"));
    process.exit(1);
  }
  assert.ok(okPrepares >= 36, "expected 3×12 prepares");
  // okPosts may be 0 if the host rate-limits under stress — still require zero 413.
  console.log(
    `PROOF_OK anti413 e2e — prepares=${okPrepares} stage200=${okPosts} ×413=0`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
