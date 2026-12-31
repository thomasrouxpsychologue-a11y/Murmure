/** Shared staging budget, a full database and large files without a loopback server, through the real handlers. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adpcmBytesFor } from "../src/lib/adpcm";
import { CLIENT_UPLOAD_BYTES, DATABASE_ASSUMED_BYTES, MAX_AUDIO_SECONDS, PCM_RATE, STAGE_TOTAL_BYTES, STAGING_BUDGET_BYTES } from "../src/lib/audio-limits";
import { buildDiarizationResult } from "../src/lib/diarization-build";
import { bundledFfmpegPath } from "../src/lib/ffmpeg-normalize";

const MIB = 1024 * 1024;

export async function auditStorageServer() {
  const diarize = await import("../src/app/api/diarize-audio/route");
  const decoupe = await import("../src/app/api/decoupe/route");
  const history = await import("../src/app/api/history/route");
  const { sql, isDiskFull } = await import("../src/lib/db");
  const budget = await import("../src/lib/stage-budget");
  const staged = await import("../src/lib/staged-source");
  const { stageAudioChunk } = await import("../src/lib/server-mp3-pipeline");
  const { stageCutSlice } = await import("../src/lib/cut-store");

  const post = async (route: { POST: (r: Request) => Promise<Response> }, fields: Record<string, string | number>, bytes?: Uint8Array, key = "audio") => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    if (bytes) form.append(key, new Blob([bytes as BlobPart]), "c.bin");
    const res = await route.POST(new Request("http://local/api/x", { method: "POST", body: form }));
    assert.notEqual(res.status, 502);
    const json = res.headers.get("content-type")?.includes("json") ? await res.json() : {};
    return { status: res.status, json };
  };
  let n = 0;
  const upload = async (route: typeof diarize, bytes: Uint8Array, name: string) => {
    const base = { uploadId: `store_${Date.now()}_${n++}`, chunkTotal: Math.ceil(bytes.length / CLIENT_UPLOAD_BYTES), originalName: name, name, engine: "openai" };
    for (let i = 0; i < base.chunkTotal; i++) {
      const r = await post(route, { ...base, phase: "stage", chunkIndex: i }, bytes.subarray(i * CLIENT_UPLOAD_BYTES, (i + 1) * CLIENT_UPLOAD_BYTES));
      if (r.status !== 200) return { base, r };
    }
    return { base, r: { status: 200, json: {} } };
  };
  const prepare = async (base: Record<string, string | number>) => {
    let r = await post(diarize, { ...base, phase: "run", chunkIndex: 0, wait: 1 });
    while (r.status === 200 && !r.json.prepared) r = await post(diarize, { ...base, phase: "run", chunkIndex: 0, prepareStep: r.json.prepareStep, wait: 1 });
    return r;
  };
  const left = async (id: string) =>
    (await sql(`select 1 from audio_stage_parts where upload_id = $1 union all select 1 from audio_stage_uploads where upload_id = $1 union all select 1 from audio_stage_results where upload_id = $1`, [id])).length;
  const saveHistory = async () => {
    const id = `dia_store_${Date.now()}_${n++}`;
    const result = buildDiarizationResult({ title: "Séance", method: "m", raw: [{ speaker: "A", text: "Bonjour à vous", start: 0, end: 2 }] });
    const entry = new TextEncoder().encode(JSON.stringify({ id, result, markdown: "# Séance\n", precision: false, uploadParts: 1 }));
    const r = await post(history, { action: "save", id, transferId: `tr_${id}`, index: 0, total: 1, mode: "create" }, entry, "chunk");
    if (r.status === 200) await post(history, { action: "delete", id });
    return r;
  };
  const refused = (r: { status: number; json: { code?: string; retryable?: boolean; error?: string } }, code: string) => {
    assert.equal(r.json.code, code, JSON.stringify(r.json));
    assert.equal(r.json.retryable, false);
    assert.ok(r.status >= 400);
  };

  // The largest file and the longest prepared audio fit the budget together, with room left for history.
  assert.ok(STAGE_TOTAL_BYTES + adpcmBytesFor(MAX_AUDIO_SECONDS * PCM_RATE) + 32 * MIB <= STAGING_BUDGET_BYTES);
  assert.equal(budget.budgetFor(DATABASE_ASSUMED_BYTES, 64 * MIB), STAGING_BUDGET_BYTES);
  assert.equal(budget.parseDbSize("1024MB"), 1024 * MIB);
  assert.equal(budget.parseDbSize("-1"), 0);
  assert.ok(budget.budgetFor(512 * MIB, 100 * MIB) === 284 * MIB);
  assert.ok(isDiskFull({ message: "could not extend file because project size limit (1024 MB) has been exceeded" }));
  assert.ok(!isDiskFull({ code: "53300", message: "too many connections" }));

  const dir = mkdtempSync(join(tmpdir(), "audit-store-"));
  const make = (name: string, args: string[], sec: number) => {
    const out = join(dir, name);
    execFileSync(bundledFfmpegPath(), ["-y", "-f", "lavfi", "-i", `sine=frequency=220:duration=${sec}`, ...args, out], { stdio: "ignore" });
    return readFileSync(out);
  };
  const empty = () => sql(`truncate audio_stage_parts, audio_stage_results, audio_stage_speakers, audio_stage_uploads`);

  try {
    await empty();
    const mp3 = make("s.mp3", ["-ar", "16000", "-ac", "1", "-b:a", "16k"], 400);

    // Imports and cutting sessions of all viewers share one budget.
    budget.setStagingBudget(4 * MIB);
    const filler = new Uint8Array(256 * 1024);
    for (let i = 0; i < 8; i++) await stageAudioChunk({ sub: "alice", uploadId: "fill_import", chunkIndex: i, chunkTotal: 8, bytes: filler });
    for (let i = 0; i < 7; i++) await stageCutSlice("bob", "fill_cut_1", i, 7, filler, "x");
    const noRoom = await upload(diarize, mp3, "s.mp3");
    refused(noRoom.r, "staging_full");
    assert.equal(noRoom.r.json.alone, undefined);
    assert.match(noRoom.r.json.error, /espace temporaire/);
    assert.equal(await left(noRoom.base.uploadId), 0);
    refused((await upload(decoupe, mp3, "s.mp3")).r, "staging_full");
    assert.ok((await left("fill_import")) > 0, "an active import of someone else is kept");
    assert.equal((await saveHistory()).status, 200);

    // Idle sessions give way.
    budget.setStagingBudget(4 * MIB, { own: 0, other: 0 });
    await sql(`update audio_stage_uploads set created_at = now() - interval '1 minute'`);
    await sql(`update audio_stage_uploads set created_at = now() - interval '2 minutes' where upload_id = 'fill_import'`);
    const room = await upload(diarize, mp3, "s.mp3");
    assert.equal(room.r.status, 200, JSON.stringify(room.r.json));
    assert.equal(await left("fill_import"), 0);
    await empty();

    // Preparation that outgrows the budget stops and frees its import.
    budget.setStagingBudget(3 * MIB);
    const grows = await upload(diarize, mp3, "s.mp3");
    assert.equal(grows.r.status, 200);
    const tooBig = await prepare(grows.base);
    refused(tooBig, "staging_full");
    assert.equal(tooBig.json.alone, true, "a file too large on its own is told apart");
    assert.equal(await left(grows.base.uploadId), 0);
    budget.setStagingBudget(undefined);
    console.log("ok one staging budget across imports, cutting sessions and viewers");

    // A database that refuses to grow. As in Postgres, only emptying the tables gives space back.
    await sql(`create table audit_disk (full_now boolean, cap bigint)`);
    await sql(`insert into audit_disk values (false, 1500000)`);
    await sql(`create function audit_disk_check() returns trigger language plpgsql as $$
      begin
        if (select full_now from audit_disk) or (select coalesce(sum(octet_length(bytes)), 0) from audio_stage_parts) > (select cap from audit_disk) then
          raise exception 'could not extend file because project size limit (1024 MB) has been exceeded' using errcode = '53100';
        end if;
        return new;
      end $$`);
    await sql(`create function audit_disk_free() returns trigger language plpgsql as $$ begin update audit_disk set full_now = false; return null; end $$`);
    await sql(`create trigger audit_full before insert on audio_stage_parts for each row execute function audit_disk_check()`);
    await sql(`create trigger audit_full before insert or update on audio_stage_uploads for each row execute function audit_disk_check()`);
    await sql(`create trigger audit_full before insert on diarization_history for each row execute function audit_disk_check()`);
    await sql(`create trigger audit_free after truncate on audio_stage_parts for each statement execute function audit_disk_free()`);
    try {
      const big = await upload(diarize, new Uint8Array(3 * MIB), "big.mp3");
      refused(big.r, "database_full");
      assert.equal(await left(big.base.uploadId), 0);
      assert.equal((await saveHistory()).status, 200, "history stays writable");

      const prep = await upload(diarize, mp3, "s.mp3");
      assert.equal(prep.r.status, 200);
      refused(await prepare(prep.base), "database_full");
      assert.equal(await left(prep.base.uploadId), 0);

      refused((await upload(decoupe, new Uint8Array(3 * MIB), "big.mp3")).r, "database_full");
      assert.equal((await sql(`select 1 from audio_stage_parts`)).length, 0);

      // Full in the middle of transcription.
      await sql(`update audit_disk set cap = 100000000`);
      const mid = await upload(diarize, mp3.subarray(0, 200_000), "s.mp3");
      assert.equal((await prepare(mid.base)).json.prepared, true);
      await sql(`update audit_disk set full_now = true`);
      refused(await post(diarize, { ...mid.base, phase: "part", chunkIndex: 0 }), "database_full");
      assert.equal(await left(mid.base.uploadId), 0);
      assert.equal((await saveHistory()).status, 200);

      // History wins over temporary audio.
      await stageAudioChunk({ sub: "alice", uploadId: "fill_import", chunkIndex: 0, chunkTotal: 1, bytes: filler });
      await sql(`update audit_disk set full_now = true`);
      assert.equal((await saveHistory()).status, 200);
      assert.equal(await left("fill_import"), 0);
      await sql(`update audit_disk set cap = -1`);
      refused(await saveHistory(), "database_full");
    } finally {
      await sql(`drop function audit_disk_check() cascade`);
      await sql(`drop function audit_disk_free() cascade`);
      await sql(`drop table audit_disk`);
      await empty();
    }
    console.log("ok a full database fails the import cleanly and leaves history writable");

    // Without a loopback server, large files go through temporary files.
    assert.equal(await staged.loopbackWorks(), true, "ffmpeg reaches the loopback server here");
    const temps = () => readdirSync(tmpdir()).filter((f) => f.startsWith("interlocuteurs-norm-")).length;
    staged.setWholeCopyLimit(0);
    staged.setStagedFallback(true);
    try {
      for (const [name, args] of [["f.mp3", ["-b:a", "32k"]], ["f.aac", ["-c:a", "aac", "-b:a", "32k"]], ["f.m4a", ["-c:a", "aac", "-b:a", "32k"]]] as const) {
        const before = temps();
        const up = await upload(diarize, make(name, [...args], 700), name);
        const r = await prepare(up.base);
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.ok(Math.abs(r.json.durationSec - 700) < 1, `${name} ${r.json.durationSec}`);
        assert.ok(temps() <= before, "temporary files are removed");
        await post(diarize, { ...up.base, phase: "done" });
      }
      const m4a = readFileSync(join(dir, "f.m4a"));
      staged.setStagedFallback(true, m4a.length - 1);
      const tight = await upload(diarize, m4a, "f.m4a");
      const r = await prepare(tight.base);
      refused(r, "no_disk");
      assert.match(r.json.error, /MP3/);
      assert.equal(await left(tight.base.uploadId), 0);
      // A raw MP3 needs only a stretch at a time.
      const raw = make("g.mp3", ["-b:a", "32k"], 700);
      staged.setStagedFallback(true, raw.length - 1);
      const part = await upload(diarize, raw, "g.mp3");
      assert.equal((await prepare(part.base)).json.prepared, true);
      await post(diarize, { ...part.base, phase: "done" });
    } finally {
      staged.setStagedFallback(false);
      staged.setWholeCopyLimit(undefined);
    }
    console.log("ok large files without a loopback server");
  } finally {
    budget.setStagingBudget(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
}
