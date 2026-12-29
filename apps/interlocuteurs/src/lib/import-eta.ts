/**
 * Remaining-time estimate for one import.
 * Each phase extrapolates from the time its finished requests took.
 * Phases that have not started use a typical cost until they report.
 */

import { readAdpcmHeader } from "./adpcm";
import { sniffAudioExt } from "./audio-file";
import { CHUNK_OVERLAP_SECONDS, MAX_AUDIO_SECONDS, PCM_RATE, SEGMENT_SECONDS } from "./audio-limits";
import { parseWavInfo } from "./wav-split";

/** Typical wall time of one transcription request per second of audio. */
const TYPICAL_PART_RATIO = 0.32;
const TYPICAL_PREPARE_MS = 1_500;
/** Transcription parts that run one after another before the rest run in parallel. */
export const SEED_PARTS = 2;

const MP3_KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function mp3Kbps(head: Uint8Array): { kbps: number; skip: number } | null {
  let skip = 0;
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33 && head.length > 10) {
    skip = 10 + ((head[6]! << 21) | (head[7]! << 14) | (head[8]! << 7) | head[9]!);
  }
  for (let i = skip; i + 4 <= head.length; i++) {
    if (head[i] !== 0xff || (head[i + 1]! & 0xe0) !== 0xe0) continue;
    const version = (head[i + 1]! >> 3) & 3;
    const layer = (head[i + 1]! >> 1) & 3;
    const idx = head[i + 2]! >> 4;
    if (version === 1 || layer !== 1 || idx === 0 || idx === 15) continue;
    return { kbps: (version === 3 ? MP3_KBPS_V1 : MP3_KBPS_V2)[idx]!, skip };
  }
  return null;
}

/** Rough audio length from the first bytes of the upload, before the server knows it. */
export function guessAudioSeconds(head: Uint8Array, size: number): number {
  const ext = sniffAudioExt(head);
  let seconds: number;
  if (ext === "wav") {
    const adpcm = readAdpcmHeader(head);
    const info = parseWavInfo(head);
    if (adpcm !== null) seconds = adpcm / PCM_RATE;
    else if (info) seconds = (size - info.dataStart) / info.blockAlign / info.sampleRate;
    else seconds = size / 32_000;
  } else if (ext === "mp3") {
    const m = mp3Kbps(head);
    seconds = m ? ((size - m.skip) * 8) / (m.kbps * 1000) : size / 8_000;
  } else if (ext === "flac" || ext === "caf" || ext === "aiff") {
    seconds = size / 64_000;
  } else {
    seconds = size / 12_000;
  }
  return Math.min(MAX_AUDIO_SECONDS, Math.max(1, seconds));
}

function partsFor(seconds: number): number {
  if (seconds <= SEGMENT_SECONDS) return 1;
  return Math.ceil((seconds - CHUNK_OVERLAP_SECONDS) / (SEGMENT_SECONDS - CHUNK_OVERLAP_SECONDS));
}

export class ImportEta {
  private phase: "upload" | "prepare" | "transcribe" = "upload";
  private phaseStart: number;
  private started = false;

  private slicesDone = 0;
  private prepareMs = 0;
  private prepareSteps = 0;
  private preparedSec = 0;
  private audioSec: number;
  private parts: number;
  private partsDone = 0;
  private partMsTotal = 0;
  private readonly inFlight = new Map<number, number>();
  private flow: { coveredSec: number; busyMs: number; calls: number; at: number } | null = null;

  constructor(
    private readonly slices: number,
    audioSec: number,
    private readonly uploadParallel: number,
    private readonly partParallel: number,
    now = Date.now(),
  ) {
    this.audioSec = audioSec;
    this.parts = partsFor(audioSec);
    this.phaseStart = now;
  }

  sliceDone() {
    this.started = true;
    this.slicesDone += 1;
  }

  startPrepare(now = Date.now()) {
    this.phase = "prepare";
    this.phaseStart = now;
  }

  prepareStepDone(preparedSec: number, now = Date.now()) {
    this.started = true;
    this.prepareSteps += 1;
    this.prepareMs = now - this.phaseStart;
    this.preparedSec = preparedSec;
    if (preparedSec >= this.audioSec) this.audioSec = Math.min(MAX_AUDIO_SECONDS, preparedSec * 1.5);
    this.parts = partsFor(this.audioSec);
  }

  startTranscribe(parts: number, audioSec: number, now = Date.now()) {
    this.started = true;
    this.phase = "transcribe";
    this.phaseStart = now;
    this.parts = parts;
    if (audioSec > 0) this.audioSec = audioSec;
  }

  partStarted(i: number, now = Date.now()) {
    this.inFlight.set(i, now);
  }

  partDone(i: number, now = Date.now()) {
    this.partsDone += 1;
    this.partMsTotal += now - (this.inFlight.get(i) ?? now);
    this.inFlight.delete(i);
  }

  /** Progress of calls whose length varies: audio covered so far and time spent by all calls. */
  covered(coveredSec: number, busyMs: number, calls: number, now = Date.now()) {
    this.flow = { coveredSec, busyMs, calls, at: now };
  }

  private flowMs(now: number): number {
    const f = this.flow!;
    const left = Math.max(0, this.audioSec - f.coveredSec);
    if (left < 0.05 || f.coveredSec <= 0) return 0;
    const work = (f.busyMs / f.coveredSec) * left;
    const perCall = f.busyMs / f.calls;
    const lanes = Math.max(1, Math.min(this.partParallel, Math.ceil(work / perCall)));
    const alone = f.calls < SEED_PARTS ? Math.min(work, perCall) : 0;
    const total = alone + (work - alone) / lanes;
    return Math.max(perCall * 0.1, total - (now - f.at));
  }

  private partMs(): number {
    if (this.partsDone) return this.partMsTotal / this.partsDone;
    const length = Math.min(SEGMENT_SECONDS, this.audioSec / this.parts + CHUNK_OVERLAP_SECONDS);
    return Math.max(2_000, length * TYPICAL_PART_RATIO * 1000);
  }

  private transcribeMs(now: number): number {
    if (this.flow) return this.flowMs(now);
    const left = this.parts - this.partsDone;
    if (left <= 0) return 0;
    const cost = this.partMs();
    const running = [...this.inFlight.values()].map((t) => Math.max(cost * 0.1, cost - (now - t)));
    const queued = left - running.length;
    const seedLeft = Math.max(0, Math.min(SEED_PARTS, this.parts) - this.partsDone);
    if (seedLeft > 0) {
      const current = running.length ? running[0]! : cost;
      const later = seedLeft - 1 + Math.ceil((left - seedLeft) / this.partParallel);
      return current + later * cost;
    }
    // Fill the lanes that free up first with the parts still queued.
    const lanes = [...running];
    while (lanes.length < this.partParallel) lanes.push(0);
    for (let q = 0; q < queued; q++) {
      lanes.sort((x, y) => x - y);
      lanes[0] = lanes[0]! + cost;
    }
    return Math.max(...lanes);
  }

  /** Milliseconds left, or null before the first request has finished. */
  remainingMs(now = Date.now()): number | null {
    if (!this.started) return null;
    if (this.phase === "transcribe") return this.transcribeMs(now);
    if (this.phase === "prepare") {
      const left = this.prepareSteps
        ? (this.prepareMs / Math.max(1, this.preparedSec)) * Math.max(0, this.audioSec - this.preparedSec)
        : TYPICAL_PREPARE_MS;
      return left + this.transcribeMs(now);
    }
    const spent = now - this.phaseStart;
    const perSlice = spent / Math.max(1, this.slicesDone);
    const left = this.slices - this.slicesDone;
    // The first slice goes alone; later ones share the parallel lanes.
    const upload = this.slicesDone === 1 ? (left * perSlice) / this.uploadParallel : left * perSlice;
    return upload + TYPICAL_PREPARE_MS + this.transcribeMs(now);
  }
}

export function formatRemaining(ms: number): string {
  const sec = Math.max(1, Math.ceil(ms / 1000));
  if (sec === 1) return "environ 1 s restante";
  if (sec <= 55) return `environ ${sec < 10 ? sec : Math.ceil(sec / 5) * 5} s restantes`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `environ ${min} min restante${min > 1 ? "s" : ""}`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `environ ${h} h${m ? ` ${String(m).padStart(2, "0")}` : ""} restantes`;
}
