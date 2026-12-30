/**
 * Plaud Note (and any common audio) import validation.
 * Accept WAV / MP3 / M4A / AAC / ALAC / FLAC / OGG / CAF / WEBM…
 * iOS often omits MIME — sniff magic bytes. Server ffmpeg remuxes exotic
 * containers before OpenAI.
 */

import {
  blobLooksLikeWav,
  isAcceptableAudioPick,
  isCafHeader,
  isFlacHeader,
  isIsoBmffHeader,
  isOggHeader,
  isRiffWaveHeader,
  sniffAudioExt,
} from "./audio-file";

export type PlaudKind =
  | "wav"
  | "mp3"
  | "m4a"
  | "flac"
  | "ogg"
  | "caf"
  | "webm"
  | "other"
  | "unknown";

export type PlaudValidateOk = {
  ok: true;
  kind: PlaudKind;
  /** Human-facing format label. */
  label: string;
  /** Likely a Plaud export (name / container heuristics). */
  plaudLikely: boolean;
  /** Normalized display hint for UI. */
  tip: string;
};

export type PlaudValidateErr = {
  ok: false;
  error: string;
  detail?: string;
  /** Suggest remux when container is odd. */
  needsRemux?: boolean;
};

export type PlaudValidateResult = PlaudValidateOk | PlaudValidateErr;

const PLAUD_NAME_HINT =
  /plaud|note\s*pro|enregistrement|recording|rec[_-]?\d|session|seance|séance/i;

const AUDIO_EXT_RE =
  /\.(wa(?:v|ve)|mp3|mpeg|m4a|mp4|aac|alac|flac|ogg|opus|webm|caf|aiff?|amr|3gp|wma|oga|mka|mkv|mov|m4b)$/i;

/** ID3v2 or MPEG frame sync. */
export function isMp3Header(bytes: ArrayBuffer | Uint8Array): boolean {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.length < 3) return false;
  // ID3 tag
  if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) return true;
  // Frame sync 0xFFE? (11 bits set)
  if (u8[0] === 0xff && (u8[1]! & 0xe0) === 0xe0 && (u8[1]! & 0x06) !== 0) return true;
  return false;
}

export async function blobLooksLikeMp3(blob: Blob): Promise<boolean> {
  try {
    const head = await blob.slice(0, 10).arrayBuffer();
    return isMp3Header(head);
  } catch {
    return false;
  }
}

export function looksLikePlaudFileName(name: string | undefined | null): boolean {
  if (!name?.trim()) return false;
  const n = name.trim();
  if (PLAUD_NAME_HINT.test(n)) return true;
  if (AUDIO_EXT_RE.test(n) && /[_-]?\d{4}[-_]?\d{2}/.test(n)) return true;
  return false;
}

function kindFromSniff(ext: string): PlaudKind {
  if (ext === "wav") return "wav";
  if (ext === "mp3") return "mp3";
  if (ext === "m4a" || ext === "mp4" || ext === "aac" || ext === "alac") {
    return "m4a";
  }
  if (ext === "flac") return "flac";
  if (ext === "ogg" || ext === "opus") return "ogg";
  if (ext === "caf") return "caf";
  if (ext === "webm") return "webm";
  return "other";
}

function labelForKind(kind: PlaudKind, mime: string): string {
  switch (kind) {
    case "wav":
      return "WAV";
    case "mp3":
      return "MP3";
    case "m4a":
      return "M4A / AAC / ALAC";
    case "flac":
      return "FLAC";
    case "ogg":
      return "OGG / Opus";
    case "caf":
      return "CAF";
    case "webm":
      return "WEBM";
    default:
      return mime || "audio";
  }
}

/**
 * Validate a picked/dropped file for diarization.
 * Accept any common audio; reject only empty / clearly non-audio.
 */
export async function validatePlaudAudioFile(
  file: File,
): Promise<PlaudValidateResult> {
  if (!file || file.size <= 0) {
    return {
      ok: false,
      error: "Fichier audio vide.",
      detail: "Choisissez un fichier audio (WAV, MP3, M4A, FLAC…).",
    };
  }

  if (file.size < 64) {
    return {
      ok: false,
      error: "Fichier trop petit pour être un audio valide.",
      needsRemux: true,
    };
  }

  const name = file.name?.trim() || "";
  const mime = (file.type || "").toLowerCase().split(";")[0]?.trim() ?? "";

  if (
    !isAcceptableAudioPick(file) &&
    !AUDIO_EXT_RE.test(name) &&
    !mime.startsWith("audio/")
  ) {
    return {
      ok: false,
      error: "Ce fichier ne semble pas être un audio.",
      detail: `Type reçu : ${mime || "inconnu"} · nom : ${name || "sans nom"}`,
      needsRemux: true,
    };
  }

  let head: ArrayBuffer;
  try {
    head = await file.slice(0, 16).arrayBuffer();
  } catch {
    return {
      ok: false,
      error: "Impossible de lire le fichier (navigateur / iOS).",
      detail: "Réessayez, ou partagez le fichier depuis Fichiers → Interlocuteurs.",
    };
  }

  const sniffed = sniffAudioExt(head);
  const riff = isRiffWaveHeader(head);
  const mp3 = isMp3Header(head);
  const plaudLikely =
    looksLikePlaudFileName(name) ||
    ((!mime || mime === "application/octet-stream") &&
      Boolean(sniffed || riff || mp3 || AUDIO_EXT_RE.test(name)));

  // Name says WAV but payload is not RIFF → still try (server ffmpeg); warn only if clearly garbage
  if (/\.wa(?:v|ve)$/i.test(name) && !riff && !mp3 && !sniffed) {
    const maybeWav = await blobLooksLikeWav(file);
    if (!maybeWav) {
      // Keep accepting — exotic containers sometimes misuse .wav; server remuxes.
      return {
        ok: true,
        kind: "other",
        label: "Audio (extension .wav)",
        plaudLikely,
        tip: "Conversion serveur si besoin avant OpenAI.",
      };
    }
  }

  if (riff || (await blobLooksLikeWav(file))) {
    return {
      ok: true,
      kind: "wav",
      label: "WAV",
      plaudLikely,
      tip: "WAV accepté — conversion PCM 16 kHz si besoin.",
    };
  }

  if (mp3 || (await blobLooksLikeMp3(file)) || /\.mp3$/i.test(name)) {
    return {
      ok: true,
      kind: "mp3",
      label: "MP3",
      plaudLikely,
      tip: "MP3 accepté.",
    };
  }

  if (sniffed || isIsoBmffHeader(head) || isFlacHeader(head) || isOggHeader(head) || isCafHeader(head)) {
    const kind = kindFromSniff(sniffed || (isIsoBmffHeader(head) ? "m4a" : "other"));
    return {
      ok: true,
      kind,
      label: labelForKind(kind, mime),
      plaudLikely,
      tip: "Format compressé — normalisé côté serveur avant OpenAI.",
    };
  }

  if (isAcceptableAudioPick(file) || AUDIO_EXT_RE.test(name)) {
    return {
      ok: true,
      kind: "other",
      label: mime || name.match(AUDIO_EXT_RE)?.[0]?.slice(1).toUpperCase() || "audio",
      plaudLikely,
      tip: "Audio accepté — conversion automatique si besoin.",
    };
  }

  return {
    ok: false,
    error: "Impossible de détecter un fichier audio valide.",
    detail:
      "Formats acceptés : WAV, MP3, M4A, AAC, ALAC, FLAC, OGG, CAF, WEBM. Sur iPhone, enregistrez le fichier dans Fichiers puis importez-le.",
    needsRemux: true,
  };
}

/** Broad accept — iOS Files + common Plaud / Apple / desktop exports. */
export const PLAUD_FILE_ACCEPT = [
  "audio/*",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/x-m4a",
  "audio/aac",
  "audio/flac",
  "audio/ogg",
  "audio/webm",
  "audio/x-caf",
  "audio/aiff",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  ".wav",
  ".wave",
  ".mp3",
  ".m4a",
  ".mp4",
  ".aac",
  ".alac",
  ".flac",
  ".ogg",
  ".opus",
  ".webm",
  ".caf",
  ".aiff",
  ".aif",
  ".amr",
  ".3gp",
  ".wma",
  ".oga",
  ".mka",
  ".mkv",
  ".mov",
  ".m4b",
].join(",");
