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
import { fastestCount, Lanes, PartPacing, runWindows, type PartWindow, type WindowOutcome } from "../src/lib/adaptive-parts";
import { ADPCM_HEADER_BYTES, decodeAdpcm, readAdpcmHeader } from "../src/lib/adpcm";
import { AuthSessionError, signInPath } from "../src/lib/api-fetch";
import { sniffAudioExt } from "../src/lib/audio-file";
import { CLIENT_UPLOAD_BYTES, GATEWAY_MAX_BYTES, STAGE_SLICE_LIMIT, STAGE_TOTAL_BYTES } from "../src/lib/audio-limits";
import { prepareClientWhisperParts } from "../src/lib/client-audio-chunk";
import { buildDiarizationResult, resultToTurns } from "../src/lib/diarization-build";
import { diarizeServerMp3Parts, stitchPieces } from "../src/lib/diarize-chunks";
import { effectiveSpeakerCount, parsePeople, parseSpeakerCount, parseVocabulary, vocabularyWithPeople } from "../src/lib/import-options";
import { nameSpeakers } from "../src/lib/name-speakers";
import { forgetPeople, loadPeople, savePeople } from "../src/lib/people-memory";
import { linkSpeakers } from "../src/lib/link-speakers";
import { assemblePieces, packVoice, refineTurns, unpackVoice } from "../src/lib/turn-refinement";
import { withTimedText } from "../src/lib/word-timing";
import { looksForeign, looksFrench, transcriptSentences, withFrenchText } from "../src/lib/french-transcript";
import { GatewayError, readJsonResponse } from "../src/lib/http-json";
import type { Piece } from "../src/lib/stitch";
import { formatRemaining, guessAudioSeconds, ImportEta } from "../src/lib/import-eta";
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
  assert.match(app, /const openAiOnly = isMobile \|\| isIpad;/);
  assert.match(app, /lockOpenAi: openAiOnly/);
  assert.match(app, /openAiOnly \? openaiUp/);
  assert.match(app, /<DesktopLayout [^>]*ipad=\{isIpad\}/);
  assert.match(app, /PlaudCloudPanel/);
  assert.match(app, /Importer audio Plaud/);
  const desk = readFileSync(join(root, "src/components/DesktopLayout.tsx"), "utf8");
  assert.match(desk, /PlaudCloudPanel/);
  assert.match(desk, /Choisir des fichiers audio/);
  const cloud = readFileSync(join(root, "src/components/PlaudCloudPanel.tsx"), "utf8");
  assert.match(cloud, /Traiter la sélection/);
  assert.match(cloud, /Connecter Plaud/);
  assert.doesNotMatch(cloud, /tout importer|importer tout/i);
  assert.match(app, /\/parametres\?from=mobile/);
  assert.match(desk, /\/parametres\?from=/);
  const chooser = readFileSync(join(root, "src/components/LaunchChooser.tsx"), "utf8");
  assert.match(chooser, /href="\/parametres"/);
  const settings = readFileSync(join(root, "src/components/PlaudSettingsPanel.tsx"), "utf8");
  assert.match(settings, /Connecter Plaud/);
  assert.match(settings, /Déconnecter/);
  assert.match(settings, /Cloud Sync/);
  assert.match(settings, /plaudConnectHref\("\/parametres"\)/);
  const oauth = readFileSync(join(root, "src/lib/plaud-oauth.ts"), "utf8");
  assert.match(oauth, /"\/parametres"/);
  const settingsPage = readFileSync(join(root, "src/app/parametres/page.tsx"), "utf8");
  assert.match(settingsPage, /ParametresApp/);
  const { parseDownload, parseRecordingList, allowedDownloadHost } = await import("../src/lib/plaud-parse");
  assert.deepEqual(parseRecordingList({ recordings: [{ file_id: "abc12345", name: "Séance", duration: 90 }] }).recordings[0]?.id, "abc12345");
  assert.equal(parseDownload({ contents: [{ type: "file-audio", download_url: "https://cdn.plaud.ai/a.mp3", download_available: true }] })?.url, "https://cdn.plaud.ai/a.mp3");
  assert.equal(allowedDownloadHost("https://evil.example/a.mp3"), false);
  console.log("ok Plaud cloud list stays optional, manual import remains");
  console.log("ok Paramètres can start and end the official Plaud connection");
  const hook = readFileSync(join(root, "src/lib/use-diarize.ts"), "utf8");
  assert.match(hook, /effectiveEngine: Engine = lockOpenAi \? "openai"/);
  const openai = readFileSync(join(root, "src/lib/openai.ts"), "utf8");
  assert.doesNotMatch(openai, /^\s*prompt:/m);
  assert.ok(STAGE_SLICE_LIMIT * CLIENT_UPLOAD_BYTES >= STAGE_TOTAL_BYTES);
  console.log("ok no Web Audio anywhere, /mobile and /ipad OpenAI-only, no OpenAI prompt");

  const { HISTORY_READ_BYTES, HISTORY_WRITE_BYTES, resultMeta } = await import("../src/lib/history-types");
  const { sliceBytes } = await import("../src/lib/history-client");
  assert.ok(HISTORY_WRITE_BYTES <= CLIENT_UPLOAD_BYTES);
  assert.ok(Math.ceil((HISTORY_READ_BYTES * 4) / 3) < GATEWAY_MAX_BYTES / 2);
  assert.deepEqual(sliceBytes(new Uint8Array(10), 4).map((s) => s.length), [4, 4, 2]);
  const meta = { result: { title: "t", createdAt: "", method: "pyannote-whisperx", speakers: [], segments: [], durationSec: 0, rawSegmentCount: 0 }, precision: true, uploadParts: 2 };
  assert.match(resultMeta(meta), /pyannote/);
  assert.doesNotMatch(resultMeta(meta, true), /pyannote|précision/);
  console.log("ok history transfers stay under the gateway budget");

  const { historyTextFile, markdownToPlainText } = await import("../src/lib/history-text");
  const { diarizationToMarkdown } = await import("../src/lib/export-diarization");
  const saved = buildDiarizationResult({
    title: "Séance_du_jour",
    method: "gpt-4o-transcribe-diarize",
    raw: [
      { speaker: "A", text: "Bonjour, comment allez-vous ?", start: 0, end: 2 },
      { speaker: "B", text: "Très bien, merci.", start: 3, end: 5 },
    ],
  });
  const { buildMarkdownFile, formatDuration } = await import("../src/lib/markdown-file");
  saved.createdAt = "2026-12-30T15:30:00.000Z";
  const entry = { result: saved, markdown: `${diarizationToMarkdown(saved)}\n**Note** ajoutée.` };
  const stored = buildMarkdownFile(entry);
  const md = historyTextFile(stored, "md");
  assert.equal(md.filename, "2026-12-30_Seance_du_jour.md");
  assert.equal(md.content, stored.content);
  assert.match(md.content, /^# Séance_du_jour\n\n\*\*Date\*\* : mercredi 30 décembre 2026 à 16:30\n\n\*\*Durée\*\* : 5 s\n\n\*\*Locuteurs\*\* : Locuteur 1, Locuteur 2\n\n## Diarisation\n\n### Locuteur 1\n/);
  assert.equal(md.content.match(/2026/g)?.length, 1, "the date appears once");
  assert.ok(md.content.endsWith("**Note** ajoutée.\n"));
  const txt = historyTextFile(stored, "txt");
  assert.equal(txt.filename, "2026-12-30_Seance_du_jour.txt");
  assert.ok(txt.content.startsWith("Séance_du_jour\n\nDate : mercredi"));
  assert.match(txt.content, /Locuteur 1\n\nBonjour, comment allez-vous \?\n\nLocuteur 2\n\nTrès bien, merci\.\n\nNote ajoutée\.\n$/);
  assert.doesNotMatch(txt.content, /#|\*|^_/m);
  const rebuilt = buildMarkdownFile({ result: saved, markdown: " " }).content;
  assert.equal(rebuilt, buildMarkdownFile({ result: saved, markdown: diarizationToMarkdown(saved) }).content);
  assert.equal(rebuilt, buildMarkdownFile({ result: saved, markdown: "# Séance_du_jour\n" }).content);
  assert.match(buildMarkdownFile({ result: saved, markdown: "# Autre titre\n\nTexte libre" }).content, /^# Autre titre\n[\s\S]*## Diarisation\n\nTexte libre\n$/);
  assert.deepEqual([42, 750, 3900].map(formatDuration), ["42 s", "12 min 30 s", "1 h 05 min"]);
  assert.equal(markdownToPlainText("> *cité* et _souligné_\n\n---\n\n- [lien](https://x.fr) 2 * 3"), "cité et souligné\n\n• lien (https://x.fr) 2 * 3\n");
  console.log("ok history entries open as Markdown and plain text");

  const bridge = await import("../src/lib/murmure-bridge");
  const { bridgeReturnOrigin, packSegments, sealFitting } = await import("../src/lib/murmure-answer");
  const keys = await bridge.newBridgeKeys();
  const nonce = bridge.newBridgeNonce();
  const ask = { nonce, viewer: "a".repeat(32), key: keys.publicKey, surface: "ipad" as const, offset: 50, fileId: "dia_12345678" };
  assert.deepEqual(bridge.parseBridgeQuery(bridge.bridgeQuery(ask)), ask);
  assert.equal(bridge.parseBridgeQuery(bridge.bridgeQuery(ask).replace("s=ipad", "s=evil")), null);
  assert.equal(bridgeReturnOrigin({ hostname: "interlocuteurs.apps.grok.bot" }, "?p=4000"), "https://murmure-5075.apps.grok.bot");
  assert.equal(bridgeReturnOrigin({ hostname: "127.0.0.1" }, "?p=4000"), "http://127.0.0.1:4000");
  const file = { id: "dia_12345678", filename: stored.filename, title: "t", startedAt: saved.createdAt, durationSec: 5, speakers: [], speakerCount: 2, size: 10, updatedAt: saved.createdAt };
  const answer = { nonce, viewer: ask.viewer, contents: [{ file, content: stored.content, segments: packSegments(saved) }] };
  const sealed = await sealFitting(answer, keys.publicKey);
  assert.deepEqual(await bridge.openAnswer(sealed, nonce, keys.privateKey), answer);
  await assert.rejects(bridge.openAnswer(sealed, bridge.newBridgeNonce(), keys.privateKey));
  assert.equal((await bridge.openAnswer(await sealFitting(answer, keys.publicKey, 10), nonce, keys.privateKey)).error, "too_large");
  console.log("ok files go back to Murmure only, sealed for its tab");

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
        if (name === "a.mp3") assert.ok(Math.abs(guessAudioSeconds(bytes, bytes.length) - 20) < 2);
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
      assert.ok(Math.abs(guessAudioSeconds(joined, joined.length) - 30) < 0.05);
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

  const french = "Est-ce que vous avez bien dormi cette semaine ? Oui, beaucoup mieux depuis mardi.";
  const aligned = withFrenchText(
    [
      { speaker: "A", text: "Did you sleep well this week?", start: 0, end: 3 },
      { speaker: "B", text: "Uh", start: 3.1, end: 3.2 },
      { speaker: "B", text: "Yes, much better since Tuesday.", start: 3.5, end: 6 },
    ],
    french,
  );
  assert.deepEqual(aligned.map((s) => [s.speaker, s.text]), [
    ["A", "Est-ce que vous avez bien dormi cette semaine ?"],
    ["B", "Oui, beaucoup mieux depuis mardi."],
  ]);
  assert.ok(looksFrench(french) && !looksFrench("Did you sleep well this week?"));
  const mixed = "Bonjour à tous. Thanks for coming with us today.";
  const [s1, s2] = transcriptSentences(mixed);
  assert.ok(!looksForeign(s1!) && looksForeign(s2!));
  for (const t of [
    "Game of Thrones, tu mets Game of Thrones, genre l'épisode qui va sortir là.",
    "Tu regardes The Lord of the Rings ce soir.",
    "On a fait un call to action pour le kick-off.",
    "Je regarde 鬼滅の刃 en ce moment.",
  ]) assert.ok(!looksForeign(t), `foreign title inside French: ${t}`);
  for (const t of ["But I didn't watch it.", "I think we should talk about Game of Thrones today.", "今日は会議に来てくれてありがとう。"]) {
    assert.ok(looksForeign(t), `foreign sentence: ${t}`);
  }
  const translated = withFrenchText(
    [
      { speaker: "A", text: "Bonjour à tous.", start: 0, end: 2 },
      { speaker: "B", text: "Thanks for coming with us today.", start: 2.5, end: 5 },
    ],
    mixed,
    [{ source: s1!, french: s1! }, { source: s2!, french: "Merci d'être venus aujourd'hui." }],
  );
  assert.deepEqual(translated.map((s) => [s.speaker, s.text, s.start]), [
    ["A", "Bonjour à tous.", 0],
    ["B", "Merci d'être venus aujourd'hui.", 2.5],
  ]);
  console.log("ok French transcript on speaker turns");

  const voice = (...v: number[]) => {
    const n = Math.hypot(...v);
    return { vec: v.map((x) => x / n) };
  };
  const pieces: Piece[] = [
    { offset: 0, length: 40, raw: [{ speaker: "S1", text: "un", start: 0, end: 15 }, { speaker: "S2", text: "deux", start: 16, end: 30 }], voices: { S1: voice(1, 0.1, 0), S2: voice(0, 1, 0.1) } },
    { offset: 38, length: 40, raw: [{ speaker: "1_0:A", text: "trois", start: 3, end: 15 }, { speaker: "1_0:B", text: "quatre", start: 16, end: 30 }, { speaker: "1_0:C", text: "oui", start: 31, end: 31.3 }], voices: { "1_0:A": voice(0.1, 1, 0), "1_0:B": voice(1, 0, 0.1) } },
    { offset: 76, length: 40, raw: [{ speaker: "2_0:A", text: "cinq", start: 3, end: 20 }], voices: { "2_0:A": voice(0, 0.1, 1) } },
  ];
  const labels = (count?: number) => linkSpeakers(pieces, count).flatMap((p) => p.raw.map((r) => r.speaker));
  const auto = labels();
  assert.deepEqual(auto.slice(0, 4), ["S1", "S2", "S2", "S1"]);
  assert.equal(new Set(auto).size, 3);
  assert.equal(new Set(labels(2)).size, 2);
  assert.equal(new Set(labels(1)).size, 1);
  const bare = pieces.map((p) => ({ ...p, voices: undefined }));
  assert.equal(new Set(linkSpeakers(bare, 2).flatMap((p) => p.raw.map((r) => r.speaker))).size, 2);
  assert.equal(buildDiarizationResult({ title: "t", method: "m", raw: [{ speaker: "S10", text: "x", start: 0, end: 1 }] }).speakers[0]!.label, "Locuteur 1");
  console.log("ok voices linked across parts, speaker count honoured");

  // Word times place French words even when the engine answered in English.
  const said = ["Je dors mal depuis lundi.", "Et vous ?"];
  const timedSaid = withTimedText(
    [
      { speaker: "A", text: "I have been sleeping badly since Monday and you know", start: 0, end: 2.2 },
      { speaker: "B", text: "You?", start: 2.4, end: 3.4 },
    ],
    said.map((s) => ({ source: s, french: s })),
    [["Je", 0.1], ["dors", 0.4], ["mal", 0.8], ["depuis", 1.1], ["lundi", 1.5], ["Et", 2.5], ["vous", 2.8]].map(([word, t]) => ({ word: String(word), start: Number(t), end: Number(t) + 0.25 })),
    4,
  )!;
  assert.deepEqual(timedSaid.map((s) => [s.speaker, s.text]), [["A", said[0]], ["B", said[1]]]);
  assert.equal(withTimedText(timedSaid, [{ source: said[0]!, french: said[0]! }], [{ word: "autre", start: 0, end: 1 }], 4), null);

  const va = voice(1, 0, 0, 0).vec;
  const vb = voice(0, 1, 0, 0).vec;
  assert.ok(unpackVoice(packVoice(va))[0]! > 0.99);
  const line = (speaker: string, text: string, t: number, seg: number) =>
    text.split(" ").map((w, i) => ({ speaker, text: w, start: t + i * 0.4, end: t + i * 0.4 + 0.3, seg }));
  const win = (t: number, v: number[]) => ({ t, d: 2, v: packVoice(v) });
  const flat = (l: { text: string }[]) => l.map((s) => s.text).join(" ");
  const talk = [
    ...line("S1", "Bonjour merci d'être venu ce matin.", 0, 0),
    ...line("S2", "Merci de me recevoir aujourd'hui.", 3, 1),
    ...line("S1", "Oui.", 5.5, 2),
    ...line("S2", "Je voulais vous parler du travail.", 6, 3),
    // The engine gave this sentence to the wrong speaker.
    ...line("S2", "Racontez moi ce qui se passe là-bas.", 9, 3),
    ...line("S1", "Prenez votre temps pour répondre.", 12, 4),
  ];
  const wins = [0, 1, 9, 10, 11, 12, 13].map((t) => win(t, va)).concat([3, 4, 5, 6, 7].map((t) => win(t, vb)));
  const refined = refineTurns(talk, wins, { S1: [va], S2: [vb] });
  assert.equal(flat(refined), flat(talk), "refinement keeps every word in order");
  const who = (w: string) => refined.find((s) => s.text.split(" ").includes(w))!.speaker;
  assert.equal(who("Racontez"), "S1", "voice print corrects a mislabelled sentence");
  assert.equal(who("voulais"), "S2");
  assert.equal(who("Oui."), "S1", "short interjection kept");

  const cut = [...line("S1", "Je pense que nous pouvons y aller", 0, 0), ...line("S2", "demain. Non je préfère rester ici.", 3, 1)];
  const reviewed = refineTurns(cut, [], {});
  assert.deepEqual(reviewed.map((s) => [s.speaker, s.text]), [
    ["S1", "Je pense que nous pouvons y aller"],
    ["S1", "demain."],
    ["S2", "Non je préfère rester ici."],
  ]);
  const assembled = assemblePieces([
    { offset: 0, length: 10, raw: [{ speaker: "S1", text: "un deux trois quatre", start: 7, end: 10, wordTimes: [7, 7.3, 8.2, 8.5, 8.8, 9.1, 9.4, 9.7] }] },
    { offset: 8, length: 10, raw: [{ speaker: "S1", text: "deux trois quatre cinq ?", start: 0, end: 4, wordTimes: [0.2, 0.5, 0.8, 1.1, 1.4, 1.7, 3, 3.3] }] },
  ]);
  assert.equal(flat(assembled), "un deux trois quatre cinq ?");
  assert.equal(flat(assemblePieces(pieces)), flat(stitchPieces(linkSpeakers(pieces))), "untimed parts keep the plain join");
  // One print per part is missing: with a requested count, the windows keep the second voice apart.
  const part = (offset: number, tag: string): Piece => ({
    offset,
    length: 12,
    raw: [{ speaker: `${tag}:A`, text: "un", start: 0, end: 6 }, { speaker: `${tag}:B`, text: "deux", start: 6, end: 12 }],
    voices: { [`${tag}:A`]: { vec: va } },
    windows: [win(1, va), win(7, vb)],
  });
  const partial = [part(0, "0_0"), part(20, "0_20000")];
  assert.deepEqual(assemblePieces(partial, 2).map((s) => s.speaker), ["S1", "S2", "S1", "S2"]);
  assert.equal(flat(assemblePieces(partial)), flat(stitchPieces(linkSpeakers(partial))));
  console.log("ok word timing, voice check and boundary review");

  {
    // The engine gave two clearly different voices one label.
    const sentence = "Nous reprenons ensemble le planning de la semaine prochaine.";
    const vc = voice(0, 0, 1, 0).vec;
    const heard = [va, vb, va, vb, va];
    const merged = heard.flatMap((_, i) => line("S1", sentence, i * 6, 0)).concat(line("S2", sentence, 30, 1), line("S2", sentence, 36, 1));
    const over = (v: number[], i: number) => [0, 1, 2].map((t) => win(i * 6 + t, v));
    const mixed = heard.flatMap(over).concat(over(vc, 5), over(vc, 6));
    const count = (l: { speaker: string }[]) => new Set(l.map((s) => s.speaker)).size;
    const seeds = { S1: [va], S2: [vc] };
    assert.equal(count(refineTurns(merged, mixed, seeds)), 2, "no split without a count");
    assert.equal(count(refineTurns(merged, mixed, seeds, 2)), 2, "no split once the count is met");
    const split = refineTurns(merged, mixed, seeds, 3);
    assert.equal(flat(split), flat(merged));
    assert.equal(count(split), 3, "a merged voice is split when a voice is missing");
    const at = (t: number) => split.find((s) => s.start! >= t)!.speaker;
    assert.equal(at(0), at(12));
    assert.equal(at(6), at(18));
    assert.notEqual(at(0), at(6));
    assert.equal(count(refineTurns(merged, mixed, seeds, 5)), 3, "a listed person who stayed silent adds no voice");
    const alone = refineTurns(merged.filter((w) => w.speaker === "S1"), mixed.slice(0, 15), { S1: [va] }, 2);
    assert.equal(count(alone), 2, "a single label can hold two voices");
    const same = heard.flatMap((_, i) => over(va, i)).concat(over(vc, 5), over(vc, 6));
    assert.equal(count(refineTurns(merged, same, seeds, 3)), 2);

    // A brief voice unlike the others founds its own group only when one is missing.
    const quiet: Piece[] = [
      { offset: 0, length: 20, raw: [{ speaker: "S1", text: "un", start: 0, end: 8 }, { speaker: "S2", text: "deux", start: 8, end: 16 }, { speaker: "0_0:C", text: "trois", start: 16, end: 18 }], voices: { S1: { vec: va }, S2: { vec: vb }, "0_0:C": { vec: vc } } },
    ];
    const linked = (c?: number) => count(linkSpeakers(quiet, c)[0]!.raw);
    assert.equal(linked(), 2);
    assert.equal(linked(2), 2);
    assert.equal(linked(3), 3);
    console.log("ok requested count finds missing voices and invents none");
  }

  const turns = resultToTurns(buildDiarizationResult({ title: "t", method: "m", raw: [
    { speaker: "S1", text: "un", start: 0, end: 2 },
    { speaker: "S1", text: "deux", start: 3.5, end: 5 },
    { speaker: "S2", text: "trois", start: 5.1, end: 6 },
    { speaker: "S1", text: "quatre", start: 6.1, end: 6.8 },
    { speaker: "S1", text: "cinq.", start: 12, end: 13 },
    { speaker: "S1", text: "six", start: 16, end: 17 },
    { speaker: "S1", text: "sept", start: 20, end: 21 },
    { speaker: "S2", text: "huit", start: 21.2, end: 22 },
  ] }));
  assert.deepEqual(turns.map((t) => t.text), ["un deux", "trois", "quatre", "cinq.", "six sept", "huit"]);
  console.log("ok same-speaker turns merged over short pauses");

  assert.equal(parseSpeakerCount("2"), 2);
  assert.equal(parseSpeakerCount(""), undefined);
  assert.equal(parseSpeakerCount("99"), undefined);
  assert.deepEqual(parseVocabulary(" Jean-Marc Thévenet, EMDR;emdr\n<a>b> , -- "), ["Jean-Marc Thévenet", "EMDR", "a b"]);
  const peopleStep = readFileSync(join(root, "src/components/PeopleStep.tsx"), "utf8");
  assert.match(peopleStep, /id="speaker-count"/);
  assert.match(peopleStep, /id="speaker-proposal"/);
  assert.match(peopleStep, /Valider et lancer la diarisation/);
  assert.match(peopleStep, /id="people-skip"/);
  assert.match(app, /id="vocabulary"/);
  assert.match(app, /<DesktopLayout [^>]*step=\{step\}/);
  assert.match(app, /onSkip=\{\(\) => void d\.startImport\(\)\}/);
  assert.match(readFileSync(join(root, "src/components/DesktopLayout.tsx"), "utf8"), /\{step \?\?/);
  const { countSpeakerVoices } = await import("../src/lib/voice-count");
  const { holdSpeakerCount } = await import("../src/lib/speaker-lock");
  assert.equal(countSpeakerVoices([]), 1);
  assert.equal(countSpeakerVoices([[1, 0], [0.99, 0.01], [0, 1], [0.02, 0.98]]), 2);
  // Two clips of one quieter voice can sit near 0.40: still one person, not two.
  const quiet = [0, 0.4, Math.sqrt(1 - 0.4 * 0.4)];
  assert.equal(countSpeakerVoices([[1, 0, 0], [0.99, 0.1, 0], [0, 1, 0], quiet, [0.98, 0.05, 0]]), 2);
  // The same near clips of a third voice still count as that third person.
  const third = [0, 0, 0.4, Math.sqrt(1 - 0.4 * 0.4)];
  assert.equal(countSpeakerVoices([[1, 0, 0, 0], [0.99, 0.08, 0, 0], [0, 1, 0, 0], [0.05, 0.99, 0, 0], [0, 0, 1, 0], third]), 3);
  // Two short clips of the second voice can match only around 0.24: still two people, not three.
  const faint = (v: number[]) => {
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  };
  assert.equal(countSpeakerVoices([
    [1, 0, 0, 0],
    [0.99, 0.08, 0, 0],
    [0.98, 0.05, 0.04, 0],
    faint([0.06, 0.12, 1, 0]),
    faint([0.04, 1, 0.12, 0.05]),
  ]), 2);
  const { searchRanges } = await import("../src/lib/voice-refs");
  const shortRanges = searchRanges(40 * 16000);
  assert.ok(shortRanges.length >= 1 && shortRanges.every((r) => r.to - r.from >= 3.5 * 16000), "short recordings still yield voice clips");
  const held = holdSpeakerCount([
    { speaker: "S1", text: "un", start: 0, end: 2 },
    { speaker: "S2", text: "deux", start: 2, end: 4 },
    { speaker: "S3", text: "trois", start: 4, end: 5 },
  ], 2);
  assert.equal(new Set(held.map((s) => s.speaker)).size, 2);
  const raised = holdSpeakerCount([
    { speaker: "S1", text: "un", start: 0, end: 2 },
    { speaker: "S1", text: "deux", start: 2, end: 4 },
  ], 2);
  assert.equal(new Set(raised.map((s) => s.speaker)).size, 2);
  console.log("ok optional speaker count and vocabulary");

  // People present: parsing, implied count, reuse and naming.
  assert.deepEqual(parsePeople(" Claire, julien ;JULIEN\n#Inès, --, Dr Martin (psy)"), ["Claire", "julien", "Inès", "Dr Martin (psy)"]);
  assert.equal(parsePeople(Array.from({ length: 24 }, (_, i) => `Nom${i}`)).length, 20);
  assert.equal(effectiveSpeakerCount(undefined, []), undefined);
  assert.equal(effectiveSpeakerCount(undefined, ["A1"]), undefined, "one name alone does not force a single voice");
  assert.equal(effectiveSpeakerCount(undefined, ["A1", "B2", "C3"]), 3);
  assert.equal(effectiveSpeakerCount(4, ["A1", "B2"]), 4);
  assert.equal(effectiveSpeakerCount(2, []), 2);
  assert.deepEqual(vocabularyWithPeople(["EMDR"], []), ["EMDR"]);
  assert.deepEqual(vocabularyWithPeople(["EMDR", "claire"], ["Claire", "Inès"]), ["EMDR", "claire", "Inès"]);
  const kept = new Map<string, string>();
  const memory = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
  assert.equal(loadPeople(memory), null);
  savePeople({ people: ["Claire", "Julien"], count: 3, inOrder: false }, memory);
  savePeople({ people: [] }, memory);
  assert.deepEqual(loadPeople(memory), { people: ["Claire", "Julien"], count: 3, inOrder: false });
  forgetPeople(memory);
  assert.equal(loadPeople(memory), null);

  const talkOf = (lines: [string, string][]) =>
    buildDiarizationResult({ title: "t", method: "m", raw: lines.map(([speaker, text], i) => ({ speaker, text, start: i * 6, end: i * 6 + 5 })) });
  const named = (lines: [string, string][], people: string[], count: number | undefined = effectiveSpeakerCount(undefined, people), inOrder = false) =>
    nameSpeakers(talkOf(lines), { people, count, inOrder }).speakers.map((s) => s.label);
  assert.deepEqual(
    named([["A", "Bonjour Julien, comment s'est passée votre semaine ?"], ["B", "Plutôt bien, merci Claire. J'ai mieux dormi."]], ["Julien", "Claire"]),
    ["Claire", "Julien"],
  );
  assert.deepEqual(
    named([["A", "Bonjour à tous, je m'appelle Sophie."], ["B", "Moi, c'est Marc, je gère le budget."], ["C", "Et moi je suis Inès."]], ["Inès", "Marc", "Sophie"]),
    ["Sophie", "Marc", "Inès"],
  );
  assert.deepEqual(
    named([["A", "Hélène, est-ce que tu peux commencer ?"], ["B", "Oui, je commence par le planning de l'été."], ["C", "Je n'ai rien à ajouter pour le moment."]], ["Nadia", "Paul", "Hélène"]),
    ["Locuteur 1", "Hélène", "Locuteur 3"],
    "uncertain voices stay unnamed",
  );
  const silent: [string, string][] = [["A", "On commence la réunion maintenant ?"], ["B", "Oui, allons-y tout de suite."]];
  assert.deepEqual(named(silent, ["Paul", "Nadia"]), ["Locuteur 1", "Locuteur 2"]);
  assert.deepEqual(named(silent, ["Paul", "Nadia"], 2, true), ["Paul", "Nadia"]);
  assert.deepEqual(
    named([["A", "J'ai vu Paul hier avec Nadia."], ["B", "Paul est passé ce matin."], ["C", "Il m'a dit : je m'appelle Hugo."]], ["Paul", "Nadia", "Hugo"]),
    ["Locuteur 1", "Locuteur 2", "Locuteur 3"],
  );
  assert.deepEqual(named([["A", "Je fais le point sur mes notes."]], ["Nadia"], 1), ["Nadia"]);
  assert.deepEqual(nameSpeakers(talkOf(silent), { people: ["Paul", "Nadia"], count: 2 }).people, ["Paul", "Nadia"]);
  console.log("ok people present: names, implied count, reuse, reliable naming only");

  {
    const { detectPartStarts, partsFromStarts, splitDiarization, startsForPartCount } = await import("../src/lib/diarization-parts");
    const result = {
      title: "Deux séances",
      createdAt: "2027-01-01T00:00:00.000Z",
      method: "demo",
      durationSec: 40,
      rawSegmentCount: 6,
      speakers: [
        { id: "s1", label: "Camille" },
        { id: "s2", label: "Thomas" },
        { id: "s3", label: "Léa" },
      ],
      segments: [
        { id: "a", speakerId: "s1", start: 0.2, end: 4, text: "Bonjour, on commence la séance." },
        { id: "b", speakerId: "s2", start: 4.2, end: 9, text: "Oui, je suis prêt à parler de la semaine." },
        { id: "c", speakerId: "s1", start: 9.2, end: 14, text: "Merci, à la semaine prochaine. Fin de la séance." },
        { id: "d", speakerId: "s1", start: 18, end: 22, text: "Bonjour, on ouvre la séance suivante." },
        { id: "e", speakerId: "s3", start: 22.2, end: 28, text: "Je suis Léa, je participe aussi aujourd’hui." },
        { id: "f", speakerId: "s2", start: 28.2, end: 36, text: "Nous pouvons commencer cette nouvelle réunion." },
      ],
    };
    const starts = detectPartStarts(result.segments);
    assert.deepEqual(starts, [3]);
    const parts = splitDiarization(result);
    assert.equal(parts.length, 2);
    assert.equal(parts[0]!.speakerCount, 2);
    assert.equal(parts[1]!.speakerCount, 3);
    assert.equal(parts[0]!.startMs, 0);
    assert.equal(parts[0]!.endMs, 18000);
    assert.equal(parts[1]!.startMs, 18000);
    assert.equal(parts[1]!.endMs, 40000);
    assert.equal(partsFromStarts(result, [3])[1]!.speakerLabels.join(","), "Camille,Léa,Thomas");
    const counted = startsForPartCount(result, 3);
    assert.equal(counted.ok, true);
    if (counted.ok) {
      assert.equal(counted.partCount, 3);
      assert.equal(partsFromStarts(result, counted.starts).length, 3);
    }
    console.log("ok diarization parts keep each span and its exact speaker count");
  }

  {
    const { expandKeywordSegments, resultForParts, detectPartStarts, splitDiarization } = await import("../src/lib/diarization-parts");
    const mid = {
      title: "Tour mixte",
      createdAt: "2027-01-01T00:00:00.000Z",
      method: "demo",
      durationSec: 36,
      rawSegmentCount: 3,
      speakers: [
        { id: "s1", label: "Camille" },
        { id: "s2", label: "Patient" },
      ],
      segments: [
        { id: "a", speakerId: "s1", start: 0.2, end: 10, text: "Bonjour, on commence la séance et on reprend le travail de la semaine." },
        { id: "b", speakerId: "s1", start: 10.2, end: 24, text: "On s’arrête là. Au revoir, à bientôt. Bonjour, on reprend aujourd’hui sur le sommeil." },
        { id: "c", speakerId: "s2", start: 24.2, end: 34, text: "Les nuits sont plus calmes depuis jeudi, et la dispute n’est plus revenue." },
      ],
    };
    const expanded = expandKeywordSegments(mid.segments);
    assert.ok(expanded.length > mid.segments.length);
    const starts = detectPartStarts(resultForParts(mid).segments);
    assert.equal(starts.length, 1);
    const parts = splitDiarization(mid);
    assert.equal(parts.length, 2);
    assert.match(parts[0]!.preview, /Au revoir/);
    assert.match(parts[1]!.preview, /Bonjour, on reprend aujourd’hui sur le sommeil/);
    console.log("ok keyword cuts split a turn that ends then starts a session");
  }

  // A failed import stops its other requests and names the failing step.
  const realFetch = globalThis.fetch;
  {
    const sent: Record<string, string>[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = init!.body as FormData;
      const phase = String(form.get("phase"));
      sent.push(Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)])));
      if (phase === "run") return Response.json({ ok: true, prepared: true, partCount: 1, partStartsSec: [0], durationSec: 12 });
      if (phase !== "part") return Response.json({ ok: true });
      return Response.json({ ok: true, offsetSec: 0, lengthSec: 12, raw: [
        { speaker: "0_0:A", text: "Bonjour, je m'appelle Claire.", start: 0, end: 4 },
        { speaker: "0_0:B", text: "Enchanté, ravi de vous rencontrer.", start: 5, end: 9 },
      ] });
    }) as typeof fetch;
    const run = (options?: Parameters<typeof diarizeServerMp3Parts>[0]["options"]) =>
      diarizeServerMp3Parts({ parts: [new File(["x"], "a")], title: "t", engine: "openai", options });
    const skipped = await run({ speakerCount: undefined, vocabulary: [] });
    const part = sent.find((s) => s.phase === "part")!;
    assert.ok(!("speakerCount" in part) && !("vocabulary" in part), "a skipped step sends no hint");
    assert.deepEqual(skipped.result.speakers.map((s) => s.label), ["Locuteur 1", "Locuteur 2"]);
    assert.ok(!("people" in skipped.result));
    sent.length = 0;
    const withNames = await run({ people: ["Julien", "Claire"], vocabulary: [] });
    const hinted = sent.find((s) => s.phase === "part")!;
    assert.equal(hinted.speakerCount, "2");
    assert.equal(hinted.vocabulary, "Julien, Claire");
    assert.deepEqual(withNames.result.speakers.map((s) => s.label), ["Claire", "Julien"]);
    assert.match(withNames.markdown, /### Claire\n[\s\S]*### Julien\n/);
    console.log("ok names reach the import and the Markdown; skipping sends nothing new");
  }
  const seen: string[] = [];
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const form = init!.body as FormData;
    const phase = String(form.get("phase"));
    const i = Number(form.get("chunkIndex"));
    seen.push(`${phase}:${i}`);
    if (phase === "run") return Response.json({ ok: true, prepared: true, partCount: 6, durationSec: 240, partStartsSec: [0, 40, 80, 120, 160, 200] });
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

  // Arrêter cuts an import in flight and keeps what the server already has.
  {
    const dc = await import("../src/lib/diarize-chunks");
    const store = await import("../src/lib/import-store");
    let released = 0;
    let partsAsked = 0;
    const ac = new AbortController();
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = init!.body as FormData;
      const phase = String(form.get("phase"));
      if (phase === "done") released++;
      if (phase === "run") return Response.json({ ok: true, prepared: true, partCount: 4, durationSec: 160, partStartsSec: [0, 40, 80, 120] });
      if (phase === "refs") return Response.json({ ok: true, ready: true });
      if (phase !== "part") return Response.json({ ok: true });
      partsAsked++;
      if (partsAsked === 1) {
        ac.abort();
        await new Promise((r) => setTimeout(r, 20));
      }
      if (init?.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      await new Promise((r) => setTimeout(r, 400));
      return Response.json({ ok: true, offsetSec: 0, lengthSec: 40, raw: [{ speaker: "S1", text: "Bonjour.", start: 1, end: 2 }] });
    }) as typeof fetch;
    const err = await dc.diarizeServerMp3Parts({
      parts: [new File([new Uint8Array(1000)], "a")],
      title: "Séance",
      engine: "openai",
      keepUntilSaved: true,
      signal: ac.signal,
    }).catch((e) => e);
    assert.ok(dc.isUserStop(err));
    assert.equal(dc.canResume(err), "manual");
    assert.equal(released, 0, "a stopped import keeps its progress");
    const [job] = store.pendingImports();
    assert.ok(job?.held);
    dc.releaseImport(job!.uploadId);
    globalThis.fetch = realFetch;
    console.log("ok Arrêter keeps a stopped import so it can be resumed");
  }

  // Calls are sized from the measured speed and a slow call is never repeated whole.
  const simulate = async (rate: number, stream: boolean) => {
    const durationMs = 600_000;
    const spans: [number, number][] = [];
    const failed = new Set<string>();
    let deferred = 0;
    await runWindows<WindowOutcome>({
      durationMs, parallel: 4, seed: 0,
      send: async (w: PartWindow) => {
        const id = JSON.stringify(w);
        assert.ok(!failed.has(id), "a slow call is not repeated");
        const a = w.fromMs ? w.fromMs / 1000 - (w.exactFrom ? 0 : 1) : 0;
        const b = w.toMs != null ? w.toMs / 1000 + 1 : 600;
        const L = b - a;
        assert.ok(L <= 27.5, `${L}`);
        await new Promise((r) => setImmediate(r));
        const ms = (1.5 + rate * L) * 1000;
        if (ms <= 23_000) { spans.push([a, b]); return { lengthSec: L, diarizeMs: ms, budgetMs: 23_000 }; }
        if (stream && 1.5 + rate * 20 < 20 && L > 21) {
          spans.push([a, a + 20]);
          return { lengthSec: 20, diarizeMs: (1.5 + rate * 20) * 1000, budgetMs: 23_000, resumeMs: Math.round((a + 18) * 1000) };
        }
        failed.add(id); deferred++;
        return { lengthSec: L, deferred: true, diarizeMs: 23_000, budgetMs: 23_000 };
      },
      onResult: () => undefined,
    });
    spans.sort((x, y) => x[0] - y[0]);
    assert.equal(spans[0]![0], 0);
    assert.equal(spans.at(-1)![1], 600);
    spans.slice(1).forEach((sp, i) => assert.ok(sp[0] <= spans[i]![1] - 1.9, "no gap between calls"));
    return { n: spans.length, deferred };
  };
  const fastRun = await simulate(0.25, false);
  assert.ok(fastRun.deferred === 0 && fastRun.n >= 24 && fastRun.n <= 28, JSON.stringify(fastRun));
  const slowRun = await simulate(1.2, false);
  assert.ok(slowRun.deferred <= 4 && slowRun.n > 35 && slowRun.n < 60, JSON.stringify(slowRun));
  assert.equal((await simulate(0.85, true)).deferred, 0, "a partial result avoids a lost call");
  const cost = (sec: number) => 2.5 + 0.4 * sec;
  assert.equal(fastestCount(120, 26, [0, 0, 0, 0], cost) > 5, true, "five calls over four lanes become more, shorter calls");
  assert.equal(fastestCount(90, 26, [0, 0, 0, 0], cost), 4, "calls that fill the lanes stay as they are");
  assert.equal(fastestCount(20, 26, [0, 0, 0, 0], cost), 1, "a short recording stays whole");
  const lanes = new Lanes(4);
  lanes.ease(3_000, 0);
  lanes.ease(3_000, 10);
  assert.equal(lanes.limit, 2, "a burst of rate limits halves the lanes once");
  assert.equal(lanes.wait(1_000), 2_010);
  for (let i = 0; i < 8; i++) lanes.settled();
  assert.equal(lanes.limit, 4);
  const pacing = new PartPacing();
  pacing.measured(25, 10, 23);
  const quick = pacing.windowSec();
  for (let i = 0; i < 6; i++) pacing.measured(12, 18, 23);
  assert.ok(pacing.windowSec() < quick / 2);
  const recovered = new PartPacing();
  recovered.cutOff(20, 23, 23);
  const cautious = recovered.windowSec();
  recovered.measured(10, 5.5, 23);
  assert.ok(recovered.windowSec() > 2 * cautious, "a real answer replaces the guess from a lost call");

  const asked: string[] = [];
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const form = init!.body as FormData;
    const phase = String(form.get("phase"));
    if (phase === "run") return Response.json({ ok: true, prepared: true, partCount: 1, partStartsSec: [0], durationSec: 24 });
    if (phase !== "part") return Response.json({ ok: true });
    const from = Number(form.get("fromMs"));
    const to = form.get("toMs") ? Number(form.get("toMs")) : 24_000;
    asked.push(`${from}-${to}`);
    if (asked.length === 1) return Response.json({ ok: true, deferred: true, lengthSec: 24, diarizeMs: 23_000, budgetMs: 23_000 });
    return Response.json({ ok: true, offsetSec: from / 1000, lengthSec: (to - from) / 1000, diarizeMs: 10_000, budgetMs: 23_000, raw: [{ speaker: "S1", text: `mot${from}`, start: 3, end: 4 }] });
  }) as typeof fetch;
  const paced = await diarizeServerMp3Parts({ parts: [new File(["x"], "a")], title: "t", engine: "openai" });
  assert.equal(asked.filter((q) => q === "0-24000").length, 1);
  assert.equal(paced.result.segments.length > 0, true);
  // References chosen up front let every part start together; a 429 is waited out.
  let live = 0;
  let peak = 0;
  let limited = false;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const form = init!.body as FormData;
    const phase = String(form.get("phase"));
    if (phase === "run") return Response.json({ ok: true, prepared: true, partCount: 3, partStartsSec: [0, 30, 60], durationSec: 90 });
    if (phase === "refs") return Response.json({ ok: true, ready: true, refs: 2 });
    if (phase !== "part") return Response.json({ ok: true });
    const from = Number(form.get("fromMs"));
    const to = form.get("toMs") ? Number(form.get("toMs")) : 90_000;
    peak = Math.max(peak, ++live);
    await new Promise((r) => setTimeout(r, 1_200));
    live--;
    if (!limited) {
      limited = true;
      return Response.json({ error: "OpenAI saturé (429).", retryable: true }, { status: 429 });
    }
    return Response.json({ ok: true, offsetSec: from / 1000, lengthSec: (to - from) / 1000, diarizeMs: 8_000, budgetMs: 23_000, raw: [{ speaker: "S1", text: `mot${from}`, start: 3, end: 4 }] });
  }) as typeof fetch;
  const together = await diarizeServerMp3Parts({ parts: [new File(["x"], "a")], title: "t", engine: "openai" });
  assert.equal(peak, 4, "all lanes start at once");
  assert.ok(limited && together.result.segments.length > 0);
  let quotaCalls = 0;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const phase = String((init!.body as FormData).get("phase"));
    if (phase === "run") return Response.json({ ok: true, prepared: true, partCount: 1, partStartsSec: [0], durationSec: 40 });
    if (phase !== "part") return Response.json({ ok: true });
    quotaCalls++;
    return Response.json({ error: "Crédits OpenAI épuisés.", retryable: false, code: "quota" }, { status: 500 });
  }) as typeof fetch;
  await assert.rejects(diarizeServerMp3Parts({ parts: [new File(["x"], "a")], title: "t", engine: "openai" }), /Crédits OpenAI épuisés\. \[transcription 1\/1 · HTTP 500 quota\]/);
  assert.equal(quotaCalls, 1);
  let sending = 0;
  let mostSent = 0;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const phase = String((init!.body as FormData).get("phase"));
    if (phase === "run") return Response.json({ error: "Arrêt.", retryable: false }, { status: 422 });
    if (phase === "stage") {
      mostSent = Math.max(mostSent, ++sending);
      await new Promise((r) => setTimeout(r, 10));
      sending--;
    }
    return Response.json({ ok: true });
  }) as typeof fetch;
  const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  for (const [userAgent, lanes] of [
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1", 1],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15", 1],
    ["Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140.0 Safari/537.36", 4],
  ] as const) {
    Object.defineProperty(globalThis, "navigator", { value: { userAgent }, configurable: true });
    mostSent = 0;
    const slices = Array.from({ length: 8 }, () => new File(["x"], "a"));
    await assert.rejects(diarizeServerMp3Parts({ parts: slices, title: "t", engine: "openai" }), /Arrêt/);
    assert.equal(mostSent, lanes, `upload lanes for ${userAgent}`);
  }
  if (nav) Object.defineProperty(globalThis, "navigator", nav);
  else delete (globalThis as { navigator?: unknown }).navigator;
  globalThis.fetch = realFetch;
  console.log("ok calls sized from measured speed, slow calls split at once");

  const eta = new ImportEta(4, 180, 1, 2, 0);
  assert.equal(eta.remainingMs(0), null, "no estimate before the first request");
  eta.sliceDone();
  const first = eta.remainingMs(1_000)!;
  assert.ok(first > 3_000, "estimate covers the later phases");
  eta.startPrepare(4_000);
  eta.prepareStepDone(90, 5_000);
  assert.ok(eta.remainingMs(5_000)! > 0);
  eta.startTranscribe(4, 180, 6_000);
  assert.equal(eta.remainingMs(6_000), 2 * 26 * 320);
  const flow = new ImportEta(1, 200, 1, 2, 0);
  flow.startTranscribe(5, 200, 0);
  flow.covered(100, 50_000, 5, 30_000);
  assert.equal(flow.remainingMs(30_000), 25_000);
  flow.covered(200, 100_000, 10, 55_000);
  assert.equal(flow.remainingMs(55_000), 0);
  assert.equal(formatRemaining(12_000), "environ 15 s restantes");
  assert.equal(formatRemaining(58_000), "environ 1 min restante");
  assert.equal(formatRemaining(150_000), "environ 3 min restantes");
  console.log("ok remaining-time estimate");

  {
    const limits = await import("../src/lib/audio-limits");
    const slices = await import("../src/lib/slice-store");
    const long = await import("../src/lib/long-assembly");
    const { resliceParts } = await import("../src/lib/client-audio-chunk");
    const { validatePlaudAudioFile } = await import("../src/lib/plaud-audio");
    assert.ok(limits.MAX_AUDIO_SECONDS >= 6 * 3600 && limits.STAGE_TOTAL_BYTES >= 256 * 1024 ** 2);
    assert.equal(limits.sizeCap(limits.STAGE_TOTAL_BYTES), "256 Mo");
    assert.equal(limits.sizeCap(2 * 1024 ** 3), "2 Go");
    assert.equal(parseSpeakerCount("20"), 20);
    assert.equal(parseSpeakerCount("21"), undefined);
    assert.equal(limits.sizeCap(128 * 1024 * 1024), "128 Mo");
    assert.equal(parseVocabulary(Array.from({ length: 300 }, (_, i) => `terme${i}`).join(",")).length, 200);
    assert.equal(parseVocabulary("x".repeat(150))[0]!.length, 100);
    for (const [name, type] of [["a.wma", "audio/x-ms-wma"], ["a.mkv", "video/x-matroska"], ["a.webm", "video/webm"], ["a.mov", "video/quicktime"]]) {
      assert.ok((await validatePlaudAudioFile(new File([new Uint8Array(200)], name!, { type }))).ok, name);
    }

    // Large files are sliced as they are sent.
    const bytes = new Uint8Array(500_000).map((_, i) => i % 253);
    const lazy = slices.slicesOfBlob(new Blob([bytes]), CLIENT_UPLOAD_BYTES);
    assert.deepEqual(lazy.map((p) => p.size), [CLIENT_UPLOAD_BYTES, CLIENT_UPLOAD_BYTES, 500_000 - 2 * CLIENT_UPLOAD_BYTES]);
    const sent: Uint8Array[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = init!.body as FormData;
      if (form.get("phase") === "stage") sent[Number(form.get("chunkIndex"))] = new Uint8Array(await (form.get("audio") as Blob).arrayBuffer());
      if (form.get("phase") === "run") return Response.json({ error: "Arrêt.", retryable: false }, { status: 422 });
      return Response.json({ ok: true });
    }) as typeof fetch;
    await assert.rejects(diarizeServerMp3Parts({ parts: await resliceParts(lazy, 96 * 1024), title: "t", engine: "openai" }), /Arrêt/);
    globalThis.fetch = realFetch;
    assert.equal(sent.length, 6);
    assert.ok(Buffer.concat(sent).equals(bytes));

    // Many hours keep one label per voice and every word.
    const prints = [0, 1, 2].map((k) => Array.from({ length: 16 }, (_, i) => (i % 3 === k ? 0.4 : 0)));
    const hours: Piece[] = [];
    for (let i = 0; i < 300; i++) {
      const order = [i % 3, (i + 1) % 3];
      hours.push({
        offset: i * 40,
        length: 42,
        raw: order.map((k, j) => ({ speaker: `0_${i}:${j}`, text: `voix${k} mot${i}x${j}`, start: 5 + j * 15, end: 15 + j * 15, wordTimes: [5 + j * 15, 9 + j * 15, 10 + j * 15, 15 + j * 15] })),
        voices: Object.fromEntries(order.map((k, j) => [`0_${i}:${j}`, { vec: prints[k]! }])),
      });
    }
    for (const count of [undefined, 3]) {
      const out = long.assemblePieces(hours, count);
      assert.equal(out.length, 600);
      const who = new Map<string, Set<string>>();
      for (const s of out) (who.get(s.text.split(" ")[0]!) ?? who.set(s.text.split(" ")[0]!, new Set()).get(s.text.split(" ")[0]!)!).add(s.speaker);
      assert.ok([...who.values()].every((v) => v.size === 1));
      assert.equal(new Set(out.map((s) => s.speaker)).size, 3);
    }
    assert.equal(new Set(long.assemblePieces(hours, 2).map((s) => s.speaker)).size, 2);
    // Twenty voices spread over a meeting stay apart.
    const crowd: Piece[] = Array.from({ length: 40 }, (_, i) => {
      const who = [i % 20, (i + 7) % 20];
      return {
        offset: i * 40,
        length: 42,
        raw: who.map((k, j) => ({ speaker: `0_${i}:${j}`, text: `voix${k}`, start: 5 + j * 15, end: 15 + j * 15 })),
        voices: Object.fromEntries(who.map((k, j) => [`0_${i}:${j}`, { vec: Array.from({ length: 20 }, (_, d) => (d === k ? 1 : 0)) }])),
      };
    });
    assert.equal(new Set(linkSpeakers(crowd, 20).flatMap((p) => p.raw.map((s) => s.speaker))).size, 20);
    assert.equal(new Set(linkSpeakers(crowd, 15).flatMap((p) => p.raw.map((s) => s.speaker))).size, 15);
    // A voice split off in every stretch of a long recording stays one voice throughout.
    const hidden: Piece[] = Array.from({ length: 200 }, (_, i) => {
      const label = `0_${i}:A`;
      const turns = [va, vb, va, vb, va, vb];
      return {
        offset: i * 45,
        length: 44,
        raw: turns.map((v, j) => {
          const words = `${v === va ? "alpha" : "beta"} reprend ensemble le planning de la semaine.`.split(" ");
          return { speaker: label, text: words.join(" "), start: j * 7, end: j * 7 + 6, wordTimes: words.flatMap((_, w) => [j * 7 + w * 0.7, j * 7 + w * 0.7 + 0.6]) };
        }),
        voices: { [label]: { vec: va.map((x, d) => (x + vb[d]!) / Math.SQRT2) } },
        windows: turns.flatMap((v, j) => [0, 2, 4].map((t) => win(j * 7 + t, v))),
      };
    });
    const apart = long.assemblePieces(hidden, 2);
    const voicesOf = (w: string) => new Set(apart.filter((s) => s.text.startsWith(w)).map((s) => s.speaker));
    assert.equal(voicesOf("alpha").size, 1);
    assert.equal(voicesOf("beta").size, 1);
    assert.notEqual([...voicesOf("alpha")][0], [...voicesOf("beta")][0]);
    assert.deepEqual(long.assemblePieces(hours.slice(0, 20)), assemblePieces(hours.slice(0, 20)));
    const many = buildDiarizationResult({ title: "t", method: "m", raw: Array.from({ length: 3000 }, (_, i) => ({ speaker: i === 1000 ? "S2" : "S1", text: "mot.", start: i * 0.5, end: i === 1000 ? 510 : i * 0.5 + 0.4 })) });
    assert.equal(many.segments.filter((s) => s.overlap).length, 20);
    assert.ok(resultToTurns(many).length > 3);
    console.log("ok raised limits, lazy slices and assembly of many hours");
  }

  // An interrupted import carries on where it stopped.
  {
    const dc = await import("../src/lib/diarize-chunks");
    const store = await import("../src/lib/import-store");
    const { resumePlan } = await import("../src/lib/adaptive-parts");
    const limits = await import("../src/lib/audio-limits");
    assert.ok(limits.MAX_AUDIO_SECONDS >= 8 * 3600 && limits.STREAM_MAX_BYTES >= 8 * 3600 * 32_000);

    const plan = resumePlan(
      [
        { w: { fromMs: 0, toMs: 20_000 }, r: { lengthSec: 21 } },
        { w: { fromMs: 40_000, toMs: 60_000 }, r: { lengthSec: 12, resumeMs: 49_000 } },
        { w: { fromMs: 40_000, toMs: 45_000 }, r: { lengthSec: 7 } },
      ],
      100_000,
    );
    assert.equal(plan.kept.length, 2);
    assert.deepEqual(plan.gaps, [{ fromMs: 20_000, toMs: 40_000 }]);
    assert.deepEqual(plan.rest, { fromMs: 49_000, exactFrom: true });
    assert.equal(plan.covered, 29);

    type Done = { engine: string; fromMs: number; toMs?: number; part: unknown };
    const cache: Done[] = [];
    const staged = new Set<number>();
    let fail: "none" | "quota" | "gone" = "quota";
    let asked = 0;
    let released = 0;
    const ready = { ok: true, prepared: true, partCount: 5, durationSec: 200, partStartsSec: [0, 40, 80, 120, 160] };
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = init!.body as FormData;
      const phase = String(form.get("phase"));
      if (phase === "stage") staged.add(Number(form.get("chunkIndex")));
      if (phase === "done") released++;
      if (phase === "run") return Response.json(ready);
      if (phase === "refs") return Response.json({ ok: true, ready: true });
      if (phase === "resume") {
        if (form.get("after")) return Response.json({ ok: true, done: cache.slice(1), next: null });
        return Response.json({ ok: true, found: true, state: { chunkTotal: 3, staged: [], uploaded: true, streamed: false }, progress: ready, done: cache.slice(0, 1), next: "k" });
      }
      if (phase !== "part") return Response.json({ ok: true });
      asked++;
      const fromMs = Number(form.get("fromMs"));
      const toMs = form.get("toMs") ? Number(form.get("toMs")) : undefined;
      if (fail === "gone") return Response.json({ error: "Expiré.", retryable: false, code: "expired" }, { status: 410 });
      if (fail === "quota" && cache.length >= 3) return Response.json({ error: "Crédits épuisés.", retryable: false, code: "quota" }, { status: 500 });
      assert.ok(!cache.some((c) => fromMs >= c.fromMs && fromMs < (c.toMs ?? 200_000)), "nothing is transcribed twice");
      const part = { ok: true, offsetSec: fromMs / 1000, lengthSec: ((toMs ?? 200_000) - fromMs) / 1000, diarizeMs: 5_000, budgetMs: 23_000, raw: [{ speaker: "S1", text: `mot${fromMs}.`, start: 3, end: 4 }] };
      cache.push({ engine: "openai", fromMs, ...(toMs ? { toMs } : {}), part });
      return Response.json(part);
    }) as typeof fetch;
    const parts = [0, 1, 2].map((i) => new File([new Uint8Array(1000).fill(i)], "a"));
    const gateway = { parts, chunked: true, method: "server-mp3" as const, uploadName: "a.mp3", uploadMime: "audio/mpeg" };
    const err = await dc.diarizePartsParallel({ gateway, title: "Séance", engine: "openai", options: { speakerCount: 2 }, keepUntilSaved: true }).catch((e) => e);
    assert.equal(dc.canResume(err), "manual");
    assert.equal(released, 0, "progress is kept");
    const [job] = store.pendingImports();
    assert.ok(job && job.held && job.title === "Séance" && job.options.speakerCount === 2);
    assert.equal(await dc.matchSlices(job, parts), parts);
    assert.equal(await dc.matchSlices(job, parts.map(() => new File([new Uint8Array(1000)], "b"))), null);
    const before = cache.length;
    fail = "none";
    asked = 0;
    staged.clear();
    const notes: string[] = [];
    const { point } = await dc.findImport(job);
    const out = await dc.diarizeServerMp3Parts({ parts: [], title: "", engine: "openai", resume: point!, keepUntilSaved: true, onResume: (n) => notes.push(n) });
    assert.equal(asked, cache.length - before);
    assert.equal(staged.size, 0);
    assert.ok(notes.some((n) => /déjà transcrites/.test(n)));
    assert.equal(out.result.title, "Séance");
    assert.equal(out.result.createdAt, job.createdAt);
    assert.equal(out.uploadParts, 3);
    assert.ok(out.markdown.includes("mot0."));
    assert.equal(released, 0, "kept until the result is saved");
    dc.releaseImport(out.uploadId);
    assert.equal(released, 1);
    assert.equal(store.pendingImports().length, 0);
    fail = "gone";
    const gone = await dc.diarizePartsParallel({ gateway, title: "t", engine: "openai", keepUntilSaved: true }).catch((e) => e);
    assert.equal(dc.canResume(gone), null);
    assert.equal(store.pendingImports().length, 0);

    // A very large MP3 is sent as the server converts it.
    const slice = 1024 * 1024;
    const blob = new Blob([new Uint8Array(slice)]);
    const many = Array.from({ length: 80 }, () => new File([blob], "a"));
    const got = new Set<number>();
    let most = 0;
    let stepNo = 0;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = init!.body as FormData;
      const phase = String(form.get("phase"));
      if (phase === "stage" || phase === "run") assert.equal(form.get("streamSize"), String(80 * slice));
      if (phase === "stage") got.add(Number(form.get("chunkIndex")));
      if (phase === "run") {
        if (!stepNo) most = got.size;
        if (got.size < 80) return Response.json({ ok: true, prepared: false, prepareStep: stepNo++, preparedSec: stepNo * 300, need: got.size });
        return Response.json({ ok: true, prepared: true, partCount: 1, partStartsSec: [0], durationSec: 20 });
      }
      if (phase === "part") return Response.json({ ok: true, offsetSec: 0, lengthSec: 20, raw: [{ speaker: "S1", text: "Bonjour.", start: 1, end: 2 }] });
      return Response.json({ ok: true });
    }) as typeof fetch;
    await dc.diarizeServerMp3Parts({ parts: many, title: "t", engine: "openai", streamed: true });
    assert.equal(most, limits.STREAM_AHEAD_BYTES / slice);
    assert.equal(got.size, 80);
    globalThis.fetch = realFetch;
    console.log("ok interrupted imports resume and very large files are sent in stretches");
  }

  {
    const cut = await import("../src/lib/cut-plan");
    const { CutSession } = await import("../src/lib/cut-client");
    const { zipFiles } = await import("../src/lib/zip-store");
    assert.deepEqual(["90", "1:30", "1:30,5", "01:02:03", "1m30", "2 min", "45s"].map(cut.parseTime), [90_000, 90_000, 90_500, 3_723_000, 90_000, 120_000, 45_000]);
    for (const bad of ["", "abc", "1:75", "-3", "1:"]) assert.equal(cut.parseTime(bad), null, bad);
    assert.equal(cut.formatTime(3_723_500), "1:02:03,5");
    assert.equal(cut.parseTime(cut.formatTime(83_400)), 83_400);
    assert.deepEqual(cut.splitEqual(90_000, 3), { cuts: [30_000, 60_000] });
    assert.deepEqual(cut.splitEvery(60_200, 20_000), { cuts: [20_000, 40_000] });
    assert.ok("error" in cut.splitEqual(1000, 5) && "error" in cut.splitEvery(7_200_000, 1000) && "error" in cut.splitEvery(10_000, 10_000));
    assert.ok(cut.cutRefusal([5000], 5200, 10_000) && cut.cutRefusal([], 200, 10_000) && !cut.cutRefusal([5000], 5200, 10_000, 0));
    assert.equal(cut.clampCut([2000, 5000, 8000], 1, 9000, 10_000), 7500);
    assert.deepEqual(cut.piecesOf([4000], 10_000).map((x) => [x.startMs, x.endMs]), [[0, 4000], [4000, 10_000]]);
    const ranged = cut.cutRange(cut.wholeFile(10_000), 2000, 6000, 10_000);
    assert.ok(!("error" in ranged));
    if (!("error" in ranged)) {
      assert.deepEqual(ranged.pieces.map((x) => [x.startMs, x.endMs]), [[0, 2000], [2000, 6000], [6000, 10_000]]);
      const kept = ranged.pieces.find((x) => x.startMs === 2000 && x.endMs === 6000);
      assert.deepEqual(kept && [kept.startMs, kept.endMs], [2000, 6000]);
      const left = cut.dropPiece(ranged.pieces, 1);
      assert.deepEqual(left.map((x) => [x.startMs, x.endMs]), [[0, 2000], [6000, 10_000]]);
      assert.deepEqual(cut.cutsOf(left, 10_000), [2000, 6000]);
    }
    assert.ok("error" in cut.cutRange(cut.wholeFile(10_000), 6000, 2000, 10_000));
    assert.equal(cut.pieceName("Séance 1.mp3", 2, 5, "mp3"), "Seance_1_03.mp3");
    assert.match(readFileSync(join(root, "src/components/CutApp.tsx"), "utf8"), /Début du morceau/);
    assert.match(readFileSync(join(root, "src/components/CutApp.tsx"), "utf8"), /Supprimer le morceau/);
    assert.match(readFileSync(join(root, "src/components/LaunchChooser.tsx"), "utf8"), /href="\/decoupe"/);
    const zip = new Uint8Array(await (await zipFiles([{ name: "a.txt", blob: new Blob(["hello"]) }])).arrayBuffer());
    assert.equal(new DataView(zip.buffer).getUint32(14, true), 0x3610a686, "zip crc32");

    // Upload slices stay at 192 KiB and an expired server copy is sent again.
    const source = new Uint8Array(700_000).map((_, i) => i % 251);
    const got = new Map<string, Uint8Array[]>();
    let expire = true;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = init!.body as FormData;
      const id = String(form.get("uploadId"));
      const framed = (head: unknown, body: Uint8Array) => new Response(cut.encodeFrame(head, body) as BodyInit, { headers: { "content-type": "application/octet-stream" } });
      switch (form.get("phase")) {
        case "stage": {
          const b = new Uint8Array(await (form.get("audio") as Blob).arrayBuffer());
          assert.ok(b.length <= CLIENT_UPLOAD_BYTES);
          const list = got.get(id) ?? [];
          list[Number(form.get("chunkIndex"))] = b;
          got.set(id, list);
          return Response.json({ ok: true });
        }
        case "analyze": return Response.json({ ok: true, done: true, info: { durationMs: 10_000, peakCount: 4 } });
        case "peaks": return framed({ ok: true }, new Uint8Array([1, 2, 3, 4]));
        case "cut":
          if (expire) {
            expire = false;
            return Response.json({ error: "x", code: "expired", retryable: false }, { status: 410 });
          }
          return framed({ done: true, step: 1, share: 1, ext: "mp3", mime: "audio/mpeg", size: source.length }, source.subarray(0, cut.CUT_READ_BYTES));
        case "read": {
          const o = Number(form.get("offset"));
          return framed({ ok: true }, source.subarray(o, o + Number(form.get("len"))));
        }
        default: return Response.json({ ok: true });
      }
    }) as typeof fetch;
    const { session } = await CutSession.open(new Blob([source]), "a.mp3", () => undefined);
    assert.deepEqual([...session.peaks], [1, 2, 3, 4]);
    const piece = await session.cut(0, 5000, "original", () => undefined);
    assert.ok(Buffer.from(await piece.blob.arrayBuffer()).equals(source));
    const cutFetch = globalThis.fetch;
    // A large piece is fetched while it is cut, and the server is told what arrived.
    let freed = 0;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const form = init!.body as FormData;
      const framed = (head: unknown, body: Uint8Array) => new Response(cut.encodeFrame(head, body) as BodyInit, { headers: { "content-type": "application/octet-stream" } });
      if (form.get("phase") === "cut") {
        assert.equal(form.get("stream"), "1");
        const step = Number(form.get("step"));
        freed = Number(form.get("have"));
        const ready = Math.min(source.length, (step + 1) * 300_000);
        return framed({ done: ready === source.length, step: step + 1, share: ready / source.length, ext: "wav", mime: "audio/wav", size: ready === source.length ? ready : 0, ready }, new Uint8Array(0));
      }
      const o = Number(form.get("offset"));
      assert.ok(o >= freed);
      return framed({ ok: true }, source.subarray(o, o + Number(form.get("len"))));
    }) as typeof fetch;
    const streamedPiece = await session.cut(0, 5000, "wav", () => undefined);
    assert.equal(freed, 600_000);
    assert.ok(Buffer.from(await streamedPiece.blob.arrayBuffer()).equals(source));
    globalThis.fetch = cutFetch;
    assert.equal(got.size, 2);
    for (const list of got.values()) assert.ok(Buffer.concat(list).equals(source));
    globalThis.fetch = realFetch;
    // A piece sent to an import page waits at the people step like a picked file.
    const handoff = await import("../src/lib/cut-handoff");
    const sent = new File(["x"], "Seance – morceau 1.mp3");
    handoff.handOffPiece(sent);
    assert.ok(handoff.hasPendingPiece());
    assert.equal(handoff.takePendingPiece(), sent);
    assert.ok(!handoff.hasPendingPiece());
    assert.match(app, /takePendingPiece\(\);\s*(?:const hint = takePendingResume\(\);\s*)?if \(file\) void importPickedFile\(file/);
    const hook = readFileSync(join(root, "src/lib/use-diarize.ts"), "utf8");
    const picked = hook.slice(hook.indexOf("const importPickedFile"), hook.indexOf("const startImport"));
    assert.match(picked, /setAwaiting\(/);
    assert.doesNotMatch(picked, /runDiarize\(/);
    console.log("ok decoupe cut points, time parsing, slices and re-upload");
  }
  await auditQueue(app);
}

/** Any number of files may wait; one is imported at a time and a full server keeps them waiting. */
async function auditQueue(app: string) {
  const { ImportQueue, ROOM_MESSAGE } = await import("../src/lib/import-queue");
  type Outcome = import("../src/lib/import-queue").QueueOutcome;
  const { diarizePartsParallel, isRoomMissing } = await import("../src/lib/diarize-chunks");
  const desk = readFileSync(join(root, "src/components/DesktopLayout.tsx"), "utf8");
  for (const page of [app, desk]) {
    assert.match(page, /type="file"\s+multiple/);
    assert.match(page, /importPickedFiles\(files/);
    assert.match(page, /<ImportQueuePanel /);
    assert.match(page, /Arrêter/);
    assert.match(page, /id="stop-work"/);
  }
  const cut = readFileSync(join(root, "src/components/CutApp.tsx"), "utf8");
  assert.match(cut, /Arrêter/);
  assert.doesNotMatch(cut, /statusAt === "all" \? status : null\}\s*\{note \?/);

  const realFetch = globalThis.fetch;
  const refusal = async (body: object) => {
    globalThis.fetch = (async () => Response.json({ error: "Plein.", retryable: false, ...body }, { status: 507 })) as typeof fetch;
    const gateway = { parts: [new File([new Uint8Array(100)], "a.bin")], chunked: false, method: "server-mp3" as const, uploadName: "a.mp3", uploadMime: "audio/mpeg" };
    return diarizePartsParallel({ gateway, title: "t", engine: "openai", keepUntilSaved: true, retainSlices: true }).catch((err: unknown) => err);
  };
  assert.ok(isRoomMissing(await refusal({ code: "staging_full" })));
  assert.ok(isRoomMissing(await refusal({ code: "database_full" })));
  assert.ok(!isRoomMissing(await refusal({ code: "staging_full", alone: true })));
  globalThis.fetch = realFetch;

  const files = (n: number) => Array.from({ length: n }, (_, i) => new File([new Uint8Array(200)], `seance-${i + 1}.mp3`, { type: "audio/mpeg" }));
  const settings = { engine: "openai" as const, options: { speakerCount: 2 } };
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(ok());
  };
  const q = new ImportQueue([150]);
  const seen: string[] = [];
  let running = 0;
  let most = 0;
  let script: Outcome[] = [];
  let n = 0;
  const runner = {
    idle: () => true,
    run: async (job: { name: string; settings: { options: { speakerCount?: number } } }): Promise<Outcome> => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      assert.equal(job.settings.options.speakerCount, 2);
      const o = script.shift() ?? { kind: "done" as const, uploadId: `audio_queue_${n++}` };
      if (o.kind === "done") seen.push(job.name);
      return o;
    },
    resume: async (uploadId: string): Promise<Outcome> => ({ kind: "done", uploadId }),
    abandon: () => undefined,
    halt: () => undefined,
    save: async () => true,
  };
  q.attach(runner);
  const states = () => q.snapshot().items.map((i) => i.state);
  await q.add(files(60), null);
  assert.equal(states().filter((s) => s === "waiting").length, 60);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen.length, 0, "nothing starts before the people step is confirmed");

  script = [{ kind: "room", message: "plein" }];
  q.confirm(settings);
  await until(() => q.snapshot().hold?.reason === "room");
  assert.equal(q.snapshot().hold?.message, ROOM_MESSAGE);
  assert.equal(states().filter((s) => s === "waiting").length, 60, "a full server keeps every file waiting");
  await until(() => states().every((s) => s === "done"));
  assert.deepEqual(seen, files(60).map((f) => f.name));
  assert.equal(most, 1, "one file at a time");

  script = [{ kind: "failed", message: "vide" }, { kind: "paused", uploadId: "audio_paused_1", message: "pause" }];
  await q.add([...files(4), new File([new Uint8Array(200)], "notes.pdf", { type: "application/pdf" })], settings);
  assert.equal(states().length, 5, "a finished list makes way");
  q.start();
  await until(() => q.snapshot().hold?.reason === "paused");
  assert.deepEqual(states(), ["failed", "paused", "waiting", "waiting", "failed"]);
  assert.ok(q.owns("audio_paused_1"));
  assert.ok(!q.resume("audio_other_1"));
  assert.ok(q.resume("audio_paused_1", true));
  await until(() => !q.hasWork());
  assert.deepEqual(states(), ["failed", "done", "done", "done", "failed"]);
  q.retry(q.snapshot().items[0]!.id);
  await until(() => states()[0] === "done");
  q.clear();
  assert.equal(states().length, 0);

  script = Array.from({ length: 3 }, () => ({ kind: "failed" as const, message: "x" }));
  await q.add(files(5), settings);
  q.start();
  await until(() => q.snapshot().hold?.reason === "failures");
  assert.equal(states().filter((s) => s === "waiting").length, 2);
  q.clear();
  await q.add(files(3), null);
  q.cancelDrafts();
  assert.equal(states().length, 0);
  console.log("ok any number of files wait, one at a time, and stay queued while the server is full");

  // Without device storage, Safari keeps the picked files unread and prepares each at its turn.
  const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1" }, configurable: true });
  try {
    const chunk = new Uint8Array(1024 * 1024);
    const large = new File(Array.from({ length: 130 }, () => chunk), "grande.m4a", { type: "audio/mp4" });
    const phone = new ImportQueue([150]);
    let sent = 0;
    let cleared = 0;
    phone.attach({
      ...runner,
      run: async (job: { name: string; gateway?: { parts: File[] } }): Promise<Outcome> => {
        sent += job.gateway!.parts.reduce((n, p) => n + p.size, 0);
        return { kind: "done", uploadId: `audio_queue_${n++}` };
      },
    });
    await phone.add([large, ...files(1)], settings, () => cleared++);
    assert.deepEqual(phone.snapshot().items.map((i) => [i.state, i.unstored]), [["waiting", true], ["waiting", true]]);
    assert.equal(cleared, 0, "the picker keeps its files while they wait");
    phone.start();
    await until(() => !phone.hasWork());
    assert.deepEqual(phone.snapshot().items.map((i) => i.state), ["done", "done"]);
    assert.equal(sent, large.size + 200);
    assert.equal(cleared, 1);

    // A large file already prepared alone is kept when it joins the list.
    const parts = Array.from({ length: 130 }, (_, i) => new File([chunk], `p${i}.bin`));
    await phone.addPrepared("seule.m4a", large.size, { parts, chunked: true, method: "server-mp3", uploadName: "seule.m4a", uploadMime: "audio/mp4" }, settings);
    assert.equal(phone.snapshot().items[0]!.state, "waiting");
    phone.clear();
  } finally {
    if (nav) Object.defineProperty(globalThis, "navigator", nav);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
  console.log("ok files over 128 MiB wait on Safari without device storage");

  // A list that was running carries on after a reload; one the user stopped waits.
  const store = new Map<string, string>();
  const ls = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; } },
  });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "node" }, configurable: true });
  try {
    const { rememberImport } = await import("../src/lib/import-store");
    const seed = (go: object | null, held = false) => {
      store.clear();
      const stored = { uploadName: "a.mp3", uploadMime: "audio/mpeg", size: 200, spool: "1-a" };
      store.set("interlocuteurs.queue.v1", JSON.stringify([{ id: "file_one_1", name: "a.mp3", size: 200, uploadId: "audio_back_1", settings, stored }, { id: "file_two_2", name: "b.mp3", size: 200, settings, stored }]));
      if (go) store.set("interlocuteurs.queue.go.v1", JSON.stringify(go));
      rememberImport({ uploadId: "audio_back_1", title: "a", createdAt: new Date().toISOString(), engine: "openai", options: {}, uploadName: "a.mp3", uploadMime: "audio/mpeg", chunkTotal: 1, sliceBytes: 200, size: 200, streamed: false, fingerprint: "", held, at: Date.now() });
    };
    const reopen = async () => {
      const back = new ImportQueue([150]);
      const resumed: string[] = [];
      back.attach({ ...runner, resume: async (uploadId: string): Promise<Outcome> => (resumed.push(uploadId), { kind: "done", uploadId }) });
      await back.restore();
      back.goOn();
      await new Promise((r) => setTimeout(r, 30));
      return { back, resumed };
    };
    seed({ at: Date.now(), entry: "file_one_1", reloads: 0 });
    const going = await reopen();
    assert.deepEqual(going.resumed, ["audio_back_1"]);
    assert.ok(!going.back.hasWork(), "the rest of the list follows");
    for (const [go, held] of [[null, false], [{ at: Date.now(), entry: "file_one_1", reloads: 3 }, false], [{ at: Date.now(), reloads: 0 }, true], [{ at: Date.now() - 14 * 3600_000, reloads: 0 }, false]] as const) {
      seed(go, held);
      const waiting = await reopen();
      assert.deepEqual(waiting.resumed, []);
      assert.equal(waiting.back.snapshot().hold?.reason, "restored");
    }
  } finally {
    if (ls) Object.defineProperty(globalThis, "localStorage", ls);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
    if (nav) Object.defineProperty(globalThis, "navigator", nav);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
  console.log("ok a running list carries on after a reload");

  // Arrêter holds the current file and leaves the others waiting.
  {
    const held = new ImportQueue([150]);
    let started = 0;
    let hang = true;
    let release: ((o: Outcome) => void) | null = null;
    held.attach({
      idle: () => true,
      run: async (job) => {
        started++;
        const uploadId = `audio_hold_${started}`;
        job.onStart(uploadId);
        if (!hang) return { kind: "done", uploadId };
        return new Promise<Outcome>((resolve) => {
          release = resolve;
        });
      },
      resume: async (uploadId: string): Promise<Outcome> => ({ kind: "done", uploadId }),
      abandon: () => undefined,
      halt: () => {
        hang = false;
        release?.({ kind: "paused", uploadId: "audio_hold_1", message: "arrêté" });
      },
      save: async () => true,
    });
    await held.add(files(3), settings);
    held.start();
    await until(() => Boolean(held.snapshot().items[0]?.uploadId));
    held.stop();
    await until(() => held.snapshot().hold?.reason === "user");
    assert.deepEqual(held.snapshot().items.map((i) => i.state), ["paused", "waiting", "waiting"]);
    assert.match(held.snapshot().hold!.message, /historique/);
    assert.match(held.snapshot().hold!.message, /repris ou abandonné/);
    assert.match(held.snapshot().hold!.message, /restent en attente/);
    held.start();
    await until(() => !held.hasWork());
    assert.deepEqual(held.snapshot().items.map((i) => i.state), ["done", "done", "done"]);
    console.log("ok Arrêter keeps finished work aside and leaves the other files waiting");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
