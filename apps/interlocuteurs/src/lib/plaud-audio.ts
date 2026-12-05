/**
 * First-class Plaud Note (Pro) export handling: MP3 + WAV quirks.
 * Plaud / iOS often omit MIME, use odd extensions (.wave), or ship
 * application/octet-stream with a human title that is not ASCII-safe.
 */

import {
  blobLooksLikeWav,
  isAcceptableAudioPick,
  isRiffWaveHeader,
} from "./audio-file";

export type PlaudKind = "wav" | "mp3" | "other" | "unknown";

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
  /** Suggest remux / ffmpeg when container is odd. */
  needsRemux?: boolean;
};

export type PlaudValidateResult = PlaudValidateOk | PlaudValidateErr;

const PLAUD_NAME_HINT =
  /plaud|note\s*pro|enregistrement|recording|rec[_-]?\d|session|seance|séance/i;

/** ID3v2 or MPEG frame sync. */
export function isMp3Header(bytes: ArrayBuffer | Uint8Array): boolean {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.length < 3) return false;
  // ID3 tag
  if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) return true;
  // Frame sync 0xFFE? (11 bits set)
  if (u8[0] === 0xff && (u8[1]! & 0xe0) === 0xe0) return true;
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
  // Plaud app share often: long title + .mp3/.wav, or date-like stems
  if (/\.(mp3|wav|wave)$/i.test(n) && /[_-]?\d{4}[-_]?\d{2}/.test(n)) return true;
  return false;
}

function nameSuggestsWav(name: string): boolean {
  return /\.wa(?:v|ve)$/i.test(name);
}

function nameSuggestsMp3(name: string): boolean {
  return /\.mp3$/i.test(name) || /\.mpeg$/i.test(name);
}

/**
 * Validate a picked/dropped file for ultra-precise diarization.
 * Prefer Plaud MP3/WAV; reject clearly broken containers with remux hints.
 */
export async function validatePlaudAudioFile(
  file: File,
): Promise<PlaudValidateResult> {
  if (!file || file.size <= 0) {
    return {
      ok: false,
      error: "Fichier audio vide.",
      detail: "Réexportez depuis Plaud (MP3 ou WAV) et réessayez.",
    };
  }

  if (file.size < 256) {
    return {
      ok: false,
      error: "Fichier trop petit pour être un export Plaud valide.",
      needsRemux: true,
    };
  }

  const name = file.name?.trim() || "";
  const mime = (file.type || "").toLowerCase().split(";")[0]?.trim() ?? "";

  if (!isAcceptableAudioPick(file) && !nameSuggestsWav(name) && !nameSuggestsMp3(name)) {
    return {
      ok: false,
      error: "Format non reconnu. Exportez en MP3 ou WAV depuis Plaud.",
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

  const riff = isRiffWaveHeader(head);
  const mp3 = isMp3Header(head);
  const plaudLikely =
    looksLikePlaudFileName(name) ||
    ((!mime || mime === "application/octet-stream") &&
      (riff || mp3 || nameSuggestsWav(name) || nameSuggestsMp3(name)));

  // Name says WAV but payload is not RIFF → remux needed
  if (nameSuggestsWav(name) && !riff && !mp3) {
    const maybeWav = await blobLooksLikeWav(file);
    if (!maybeWav) {
      return {
        ok: false,
        error: "Extension .wav mais contenu non-WAV (en-tête RIFF manquant).",
        detail:
          "Dans Plaud, réexportez en WAV PCM, ou convertissez avec : ffmpeg -i fichier -ac 1 -ar 16000 sortie.wav",
        needsRemux: true,
      };
    }
  }

  // Name says MP3 but no MPEG/ID3 header
  if (nameSuggestsMp3(name) && !mp3 && !riff) {
    const maybeMp3 = await blobLooksLikeMp3(file);
    if (!maybeMp3) {
      return {
        ok: false,
        error: "Extension .mp3 mais en-tête MPEG/ID3 introuvable.",
        detail:
          "Réexportez en MP3 depuis Plaud, ou remuxez : ffmpeg -i fichier -c:a libmp3lame -ar 16000 -ac 1 sortie.mp3",
        needsRemux: true,
      };
    }
  }

  // Magic-based accept even without extension (common iOS share quirk)
  if (riff || (await blobLooksLikeWav(file))) {
    return {
      ok: true,
      kind: "wav",
      label: "WAV (Plaud / PCM)",
      plaudLikely,
      tip: "WAV mono 16 kHz recommandé pour la précision maximale.",
    };
  }

  if (mp3 || (await blobLooksLikeMp3(file)) || nameSuggestsMp3(name)) {
    return {
      ok: true,
      kind: "mp3",
      label: "MP3 (export Plaud)",
      plaudLikely,
      tip: "MP3 accepté — le sidecar normalise en mono 16 kHz avant pyannote.",
    };
  }

  // Other acceptable audio (m4a, webm recorder…) — still allowed
  if (isAcceptableAudioPick(file)) {
    return {
      ok: true,
      kind: "other",
      label: mime || "audio",
      plaudLikely: false,
      tip: "Pour Plaud, préférez MP3 ou WAV. Autres formats : le sidecar tentera un remux ffmpeg.",
    };
  }

  return {
    ok: false,
    error: "Impossible de détecter un MP3 ou WAV Plaud valide.",
    detail:
      "Exportez depuis Plaud en MP3 ou WAV. Si le fichier vient d’iCloud/Mail, enregistrez-le dans Fichiers puis importez-le.",
    needsRemux: true,
  };
}

/** Accept attribute biased to Plaud exports. */
export const PLAUD_FILE_ACCEPT =
  "audio/wav,audio/x-wav,audio/wave,audio/mpeg,audio/mp3,.wav,.wave,.mp3,audio/*,.m4a,.ogg,.webm,.flac";
