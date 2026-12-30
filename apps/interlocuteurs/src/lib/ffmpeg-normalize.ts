/**
 * Server-side audio decode via ffmpeg → mono 16 kHz PCM s16le.
 *
 * Input goes through a same-request temp file so every container is seekable
 * and ffmpeg probes the real format. Pipes are the fallback when /tmp is
 * unavailable. Output is raw PCM, so no streamed WAV header can be wrong.
 */

import { execFile, spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { extensionFromName, sniffAudioExt } from "./audio-file";
import { MAX_AUDIO_SECONDS, MAX_AUDIO_TOLERANCE_SECONDS, PCM_BYTES_PER_SEC, PCM_RATE } from "./audio-limits";
import { DiarizeError } from "./diarize-error";
import { isStagedInput, setLoopbackCheck, stagedEnv, stagedInput } from "./staged-source";
import { canReduceWav, parseWavInfo, Pcm16kReducer, wavPcm, wrapPcm16k } from "./wav-split";

const execFileAsync = promisify(execFile);
const FFMPEG_TIMEOUT_MS = 20_000;
const MAX_PCM_BYTES = (MAX_AUDIO_SECONDS + MAX_AUDIO_TOLERANCE_SECONDS) * PCM_BYTES_PER_SEC;

let ffmpegBin: Promise<string | null> | undefined;

async function works(bin: string): Promise<boolean> {
  try {
    await execFileAsync(bin, ["-version"], { timeout: 8_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * The binary ships inside its npm package, so no install-time download is needed.
 * Plain path lookups: the bundler drops createRequire in production builds.
 */
export function bundledFfmpegPath(): string {
  const pkg = `@ffmpeg-installer/${process.platform}-${process.arch}`;
  const roots = [process.cwd(), dirname(process.cwd()), ...(process.argv[1] ? [dirname(process.argv[1])] : [])];
  for (const root of roots) {
    const bin = join(root, "node_modules", pkg, "ffmpeg");
    if (existsSync(bin)) return bin;
  }
  return join(process.cwd(), "node_modules", pkg, "ffmpeg");
}

async function findFfmpeg(): Promise<string | null> {
  const bundled = bundledFfmpegPath();
  if (await fs.access(bundled).then(() => true, () => false)) {
    if (await works(bundled)) return bundled;
    await fs.chmod(bundled, 0o755).catch(() => undefined);
    if (await works(bundled)) return bundled;
    // Hosts sometimes drop the executable bit: run a copy from /tmp.
    const copy = join(tmpdir(), "interlocuteurs-ffmpeg");
    try {
      await fs.copyFile(bundled, copy);
      await fs.chmod(copy, 0o755);
      if (await works(copy)) return copy;
    } catch {
      /* fall through */
    }
  }
  if (await works("ffmpeg")) return "ffmpeg";
  return null;
}

export async function resolveFfmpegBin(): Promise<string | null> {
  ffmpegBin ??= findFfmpeg();
  const bin = await ffmpegBin;
  if (!bin) ffmpegBin = undefined;
  return bin;
}

export async function hasFfmpeg(): Promise<boolean> {
  return Boolean(await resolveFfmpegBin());
}

/** Already Whisper-optimal: PCM s16le, mono, 16 kHz. */
export function isTargetPcmWav16kMono(bytes: Uint8Array): boolean {
  const info = parseWavInfo(bytes);
  return Boolean(
    info &&
      info.format === 1 &&
      info.channels === 1 &&
      info.sampleRate === PCM_RATE &&
      info.bitsPerSample === 16 &&
      info.blockAlign === 2,
  );
}

export function needsOpenAiNormalize(bytes: Uint8Array, name: string, mime: string): boolean {
  void name;
  void mime;
  if (!bytes.length) return false;
  return !isTargetPcmWav16kMono(bytes);
}

const OUTPUT_ARGS = [
  "-vn",
  "-sn",
  "-dn",
  "-map",
  "0:a:0",
  "-t",
  String(MAX_AUDIO_SECONDS + MAX_AUDIO_TOLERANCE_SECONDS + 1),
  "-ac",
  "1",
  "-ar",
  String(PCM_RATE),
  "-c:a",
  "pcm_s16le",
  "-f",
  "s16le",
  "pipe:1",
];

export type PcmSink = (chunk: Uint8Array) => void | Promise<void>;

function runFfmpeg(bin: string, args: string[], input: Uint8Array | null, sink: PcmSink): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["-hide_banner", "-loglevel", "error", "-nostdin", ...args], {
      stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
      ...(args.some(isStagedInput) ? { env: stagedEnv() } : {}),
    });
    let stderr = "";
    let total = 0;
    let failure: Error | null = null;
    let chain: Promise<void> = Promise.resolve();
    const timer = setTimeout(() => {
      failure = new DiarizeError("Conversion audio trop longue (ffmpeg timeout).", 503, true);
      child.kill("SIGKILL");
    }, FFMPEG_TIMEOUT_MS);

    child.stdout!.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_PCM_BYTES) {
        failure = tooLong();
        child.kill("SIGKILL");
        return;
      }
      child.stdout!.pause();
      chain = chain
        .then(() => sink(chunk))
        .catch((err: unknown) => {
          failure = err instanceof Error ? err : new Error(String(err));
          child.kill("SIGKILL");
        })
        .finally(() => child.stdout!.resume());
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new DiarizeError(`ffmpeg indisponible (${err.message}).`, 503, true));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      chain.then(() => {
        if (failure) return reject(failure);
        if (code !== 0) {
          return reject(
            new DiarizeError(
              `Impossible de convertir ce fichier audio (ffmpeg). Vérifiez qu’il s’agit bien d’un fichier audio. (${stderr.replace(/\S*interlocuteurs-norm-\S*?input\.\w+:?\s*/g, "").replace(/http:\/\/127\.0\.0\.1\S*?input\.\w+:?\s*/g, "").trim().slice(0, 200) || `exit ${code}`})`,
              422,
            ),
          );
        }
        resolve(total);
      });
    });
    if (input) {
      child.stdin!.on("error", () => undefined);
      child.stdin!.end(Buffer.from(input.buffer, input.byteOffset, input.byteLength));
    }
  });
}

export function tooLong(): DiarizeError {
  return new DiarizeError(
    `Enregistrement trop long (max ${MAX_AUDIO_SECONDS / 3600} h). Découpez-le en plusieurs fichiers.`,
    422,
  );
}

async function runFfmpegTempFiles(bin: string, bytes: Uint8Array, ext: string, sink: PcmSink) {
  const dir = await fs.mkdtemp(join(tmpdir(), "interlocuteurs-norm-"));
  try {
    const inputPath = join(dir, `input.${ext}`);
    await fs.writeFile(inputPath, bytes);
    return await runFfmpeg(
      bin,
      ["-protocol_whitelist", "file,pipe", "-i", inputPath, ...OUTPUT_ARGS],
      null,
      sink,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function runFfmpegPipe(bin: string, bytes: Uint8Array, sink: PcmSink) {
  return runFfmpeg(bin, ["-protocol_whitelist", "pipe", "-i", "pipe:0", ...OUTPUT_ARGS], bytes, sink);
}

/**
 * Decode any common container and stream mono 16 kHz s16le PCM to `sink`.
 * Returns the number of PCM bytes produced.
 */
export async function decodeToPcm16k(bytes: Uint8Array, name: string, sink: PcmSink): Promise<number> {
  if (isTargetPcmWav16kMono(bytes)) {
    const pcm = wavPcm(bytes);
    if (pcm.length > MAX_PCM_BYTES) throw tooLong();
    await sink(pcm);
    return pcm.length;
  }
  const bin = await resolveFfmpegBin();
  if (!bin) {
    const info = parseWavInfo(bytes);
    if (canReduceWav(info)) {
      const pcm = new Pcm16kReducer(info).push(wavPcm(bytes));
      if (pcm.length > MAX_PCM_BYTES) throw tooLong();
      await sink(pcm);
      return pcm.length;
    }
    throw new DiarizeError(
      "ffmpeg indisponible sur le serveur — impossible de convertir cet audio. Exportez en WAV depuis Plaud.",
      503,
      false,
    );
  }
  const ext = sniffAudioExt(bytes) || extensionFromName(name) || "bin";
  let produced = 0;
  const counting: PcmSink = (c) => {
    produced += c.length;
    return sink(c);
  };
  try {
    await runFfmpegTempFiles(bin, bytes, ext, counting);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (produced === 0 && code && !(err instanceof DiarizeError)) {
      await runFfmpegPipe(bin, bytes, counting);
    } else {
      throw err;
    }
  }
  if (produced < 2) {
    throw new DiarizeError("ffmpeg a produit un audio vide. Vérifiez le fichier.", 422);
  }
  return produced;
}

export function inputExtension(head: Uint8Array, name: string): string {
  return sniffAudioExt(head) || extensionFromName(name) || "bin";
}

/** Decode [startSec, startSec + lengthSec) of a file on disk or read in place. Returns PCM bytes produced. */
export async function decodeFileWindow(
  path: string,
  startSec: number,
  lengthSec: number,
  sink: PcmSink,
): Promise<number> {
  const bin = await resolveFfmpegBin();
  if (!bin) {
    throw new DiarizeError(
      "ffmpeg indisponible sur le serveur — impossible de convertir cet audio. Exportez en WAV depuis Plaud.",
      503,
      false,
    );
  }
  const output = [...OUTPUT_ARGS];
  output[output.indexOf("-t") + 1] = lengthSec.toFixed(4);
  const seek = startSec > 0 ? ["-ss", startSec.toFixed(4)] : [];
  const input = isStagedInput(path) ? await stagedInput(path, startSec, lengthSec, true) : ["-protocol_whitelist", "file,pipe", ...seek, "-i", path];
  return runFfmpeg(bin, [...input, ...output], null, sink);
}

/**
 * Decode `lengthSec` seconds of a stretch of raw MP3 or AAC frames, `skipSec`
 * after its start. The lead-in is trimmed after decoding, which leaves no gap.
 */
export async function decodeFrames(bytes: Uint8Array, kind: "mp3" | "aac", skipSec: number, lengthSec: number, sink: PcmSink): Promise<number> {
  const bin = await resolveFfmpegBin();
  if (!bin) {
    throw new DiarizeError("ffmpeg indisponible sur le serveur — impossible de convertir cet audio. Exportez en WAV depuis Plaud.", 503, false);
  }
  const output = [...OUTPUT_ARGS];
  output[output.indexOf("-t") + 1] = lengthSec.toFixed(4);
  const seek = skipSec > 0 ? ["-ss", skipSec.toFixed(4)] : [];
  let dir: string | null = null;
  try {
    let path = "";
    try {
      dir = await fs.mkdtemp(join(tmpdir(), "interlocuteurs-norm-"));
      path = join(dir, `input.${kind}`);
      await fs.writeFile(path, bytes);
    } catch {
      path = "";
    }
    if (path) return await runFfmpeg(bin, ["-protocol_whitelist", "file", "-f", kind, "-i", path, ...seek, ...output], null, sink);
    return await runFfmpeg(bin, ["-protocol_whitelist", "pipe", "-f", kind, "-i", "pipe:0", ...seek, ...output], bytes, sink);
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

setLoopbackCheck(async (url, ms) => {
  const bin = await resolveFfmpegBin();
  if (!bin) return false;
  try {
    const { stdout } = await execFileAsync(bin, ["-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "http,tcp", "-i", url, "-f", "s16le", "pipe:1"], {
      timeout: ms,
      killSignal: "SIGKILL",
      env: stagedEnv(),
      encoding: "buffer",
    });
    return stdout.length > 0;
  } catch {
    return false;
  }
});

/** Decode a whole buffer into one canonical WAV. */
export async function normalizeToPcmWav16k(
  bytes: Uint8Array,
  name: string,
): Promise<{ bytes: Uint8Array; filename: string; mime: string }> {
  const chunks: Uint8Array[] = [];
  await decodeToPcm16k(bytes, name, (c) => {
    chunks.push(c);
  });
  return { bytes: wrapPcm16k(Buffer.concat(chunks)), filename: "audio.wav", mime: "audio/wav" };
}
