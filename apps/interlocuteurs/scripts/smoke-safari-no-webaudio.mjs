/**
 * Safari must not full-decode Plaud via WebAudio (tab crash / OOM).
 * Run: node scripts/smoke-safari-no-webaudio.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

{
  const client = readFileSync(join(root, "src/lib/client-audio-chunk.ts"), "utf8");
  assert.match(client, /isAppleWebKit/);
  assert.match(client, /preferServerMp3Pipeline/);
  assert.match(client, /never full-file WebAudio decode|never decodeAudioData/i);
  assert.match(client, /splitOpaqueForServerReassemblyFromBlob/);
  assert.match(client, /blob\.slice\(off, end\)/);
  // Compressed path: WebKit checks server before WebAudio.
  assert.match(
    client,
    /if \(preferServerMp3Pipeline\(\)\)[\s\S]*splitOpaqueForServerReassemblyFromBlob/,
  );
  console.log("ok client: WebKit → opaque server slices, blob.slice slicing");
}

{
  const chunks = readFileSync(join(root, "src/lib/diarize-chunks.ts"), "utf8");
  // INT-57: whole compressed → server-mp3 path (prepare + phase=part), not WebAudio.
  assert.match(chunks, /wholeCompressed|method === \"whole\"/);
  assert.match(chunks, /server-mp3/);
  assert.match(chunks, /phase\", \"part\"/);
  assert.match(chunks, /isAppleWebKit\(\) \? 1/);
  console.log("ok diarize-chunks: server-mp3 + whole→prepare+part, serial on WebKit");
}

{
  const use = readFileSync(join(root, "src/lib/use-diarize.ts"), "utf8");
  assert.match(use, /sans décodage Safari|envoi serveur par morceaux/i);
  console.log("ok use-diarize copy: no Safari local decode");
}

{
  const status = readFileSync(join(root, "src/app/api/status/route.ts"), "utf8");
  assert.match(status, /interlocuteurs-phone-audit-2026-12-13l/);
  console.log("ok chip …12-13h");
}

console.log("\nAll smoke-safari-no-webaudio checks passed.");