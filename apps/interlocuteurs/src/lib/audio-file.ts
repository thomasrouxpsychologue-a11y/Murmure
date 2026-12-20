/**
 * Accept any original filename for display; always ship a tiny ASCII
 * `audio.<ext>` File to FormData / Whisper (Safari iOS is strict).
 */

const EXT_MIME: Record<string, string> = {
  webm: "audio/webm",
  mp3: "audio/mpeg",
  mpeg: "audio/mpeg",
  mp4: "audio/mp4",
  m4a: "audio/mp4",
  alac: "audio/mp4",
  wav: "audio/wav",
  wave: "audio/wav",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
  caf: "audio/x-caf",
  aiff: "audio/aiff",
  aif: "audio/aiff",
  amr: "audio/amr",
  "3gp": "audio/3gpp",
};

const KNOWN_EXT = Object.keys(EXT_MIME).join("|");
const EXT_RE = new RegExp(`\\.(${KNOWN_EXT})$`, "i");

export function extensionFromName(name: string | undefined | null): string {
  if (!name) return "";
  const m = name.match(EXT_RE);
  if (m?.[1]) return m[1].toLowerCase();
  if (!name.includes(".")) return "";
  const tail = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (/^[a-z0-9]{1,5}$/.test(tail) && EXT_MIME[tail]) return tail;
  return "";
}

export function extensionFromMime(mime: string | undefined | null): string {
  const t = (mime ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (t.includes("wav") || t.includes("wave")) return "wav";
  if (t.includes("mpeg") || t.includes("mp3")) return "mp3";
  if (t.includes("mp4") || t.includes("m4a") || t.includes("aac")) return "m4a";
  if (t.includes("ogg") || t.includes("opus")) return "ogg";
  if (t.includes("flac")) return "flac";
  if (t.includes("webm")) return "webm";
  if (t.includes("caf")) return "caf";
  if (t.includes("aiff") || t.includes("aif")) return "aiff";
  if (t.includes("amr")) return "amr";
  if (t.includes("3gpp") || t.includes("3gp")) return "3gp";
  return "";
}

/** True when the first bytes are a RIFF/WAVE header (Plaud / iOS often omit type). */
export function isRiffWaveHeader(bytes: ArrayBuffer | Uint8Array): boolean {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.length < 12) return false;
  return (
    u8[0] === 0x52 &&
    u8[1] === 0x49 &&
    u8[2] === 0x46 &&
    u8[3] === 0x46 &&
    u8[8] === 0x57 &&
    u8[9] === 0x41 &&
    u8[10] === 0x56 &&
    u8[11] === 0x45
  );
}

/** ID3 or MPEG frame sync — Plaud MP3 shares often lack a MIME type. */
export function isMpegAudioHeader(bytes: ArrayBuffer | Uint8Array): boolean {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.length < 3) return false;
  if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) return true;
  return u8[0] === 0xff && (u8[1]! & 0xe0) === 0xe0;
}

/** ISO BMFF (m4a / mp4 / AAC / ALAC) — `....ftyp`. */
export function isIsoBmffHeader(bytes: ArrayBuffer | Uint8Array): boolean {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return (
    u8.length >= 12 &&
    u8[4] === 0x66 &&
    u8[5] === 0x74 &&
    u8[6] === 0x79 &&
    u8[7] === 0x70
  );
}

export function isFlacHeader(bytes: ArrayBuffer | Uint8Array): boolean {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return (
    u8.length >= 4 &&
    u8[0] === 0x66 &&
    u8[1] === 0x4c &&
    u8[2] === 0x61 &&
    u8[3] === 0x43
  );
}

export function isOggHeader(bytes: ArrayBuffer | Uint8Array): boolean {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return (
    u8.length >= 4 &&
    u8[0] === 0x4f &&
    u8[1] === 0x67 &&
    u8[2] === 0x67 &&
    u8[3] === 0x53
  );
}

export function isCafHeader(bytes: ArrayBuffer | Uint8Array): boolean {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return (
    u8.length >= 4 &&
    u8[0] === 0x63 &&
    u8[1] === 0x61 &&
    u8[2] === 0x66 &&
    u8[3] === 0x66
  );
}

/**
 * Coarse container sniff for iOS (empty MIME) + wrong extensions.
 * Returns a Whisper-ish extension or "".
 */
export function sniffAudioExt(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (isRiffWaveHeader(u8)) return "wav";
  if (isMpegAudioHeader(u8)) return "mp3";
  if (isFlacHeader(u8)) return "flac";
  if (isOggHeader(u8)) return "ogg";
  if (isCafHeader(u8)) return "caf";
  if (isIsoBmffHeader(u8)) return "m4a";
  // WebM / Matroska EBML
  if (
    u8.length >= 4 &&
    u8[0] === 0x1a &&
    u8[1] === 0x45 &&
    u8[2] === 0xdf &&
    u8[3] === 0xa3
  ) {
    return "webm";
  }
  return "";
}

/** Containers that must not be naively byte-sliced (moov/mdat, FLAC frames…). */
export function isContainerAudioExt(ext: string): boolean {
  return /^(m4a|mp4|aac|alac|flac|ogg|opus|webm|caf|aiff|aif|amr|3gp)$/i.test(
    ext,
  );
}

export async function blobLooksLikeWav(blob: Blob): Promise<boolean> {
  try {
    const head = await blob.slice(0, 12).arrayBuffer();
    return isRiffWaveHeader(head);
  } catch {
    return false;
  }
}

/** Keep human title (accents, spaces, apostrophes); strip only a known audio extension. */
export function displayTitleFromFileName(rawName: string | undefined | null): string {
  if (!rawName?.trim()) return "";
  let title = rawName.trim();
  if (EXT_RE.test(title)) {
    title = title.replace(EXT_RE, "");
  }
  return title.trim() || rawName.trim();
}

/** Resolve extension for Whisper — never empty. */
export function resolveAudioExt(
  rawName: string | undefined | null,
  mime: string | undefined | null,
): string {
  return extensionFromName(rawName) || extensionFromMime(mime) || "wav";
}

/**
 * Upload filename is ALWAYS `audio.<ext>` — never derived from the original.
 * Original names (spaces, accents, apostrophes, no extension…) stay for UI only.
 */
export function safeAudioFileName(
  rawName: string | undefined | null,
  mime: string | undefined | null,
): string {
  return `audio.${resolveAudioExt(rawName, mime)}`;
}

export function mimeForAudio(
  name: string | undefined | null,
  mime: string | undefined | null,
): string {
  const raw = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  // Whisper + Safari: always normalize wav variants to audio/wav.
  if (raw.includes("wav") || raw.includes("wave") || /\.wa(?:v|ve)$/i.test(name ?? "")) {
    return "audio/wav";
  }
  if (raw.startsWith("audio/")) return raw;
  if (raw === "video/mp4" || raw === "video/quicktime") return "audio/mp4";
  const ext = resolveAudioExt(name, mime);
  return EXT_MIME[ext] ?? "audio/wav";
}

function isWavNameOrMime(name: string, mime: string): boolean {
  if (/\.wa(?:v|ve)$/i.test(name)) return true;
  const t = mime.toLowerCase();
  return t.includes("wav") || t.includes("wave");
}

/** True unless the browser clearly tagged a non-audio type. WAV always OK. */
export function isAcceptableAudioPick(file: File): boolean {
  if (!file || file.size <= 0) return false;
  const name = file.name || "";
  const t = (file.type || "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (isWavNameOrMime(name, t)) return true;
  if (t.startsWith("audio/")) return true;
  if (t === "video/mp4" || t === "video/quicktime") return true;
  if (t.startsWith("image/") || t.startsWith("text/") || t.includes("pdf") || t.includes("zip")) {
    return false;
  }
  if (!t || t === "application/octet-stream") return true;
  if (EXT_RE.test(name)) return true;
  return false;
}

function makeFile(bits: BlobPart[], name: string, type: string): File {
  try {
    return new File(bits, name, { type, lastModified: Date.now() });
  } catch {
    return new File(bits, "audio.wav", { type: "audio/wav", lastModified: Date.now() });
  }
}

/** Sync helper — may keep a live Blob reference (prefer {@link materializeAudioFile}). */
export function toWhisperFile(blob: Blob, rawName?: string | null): File {
  const original =
    rawName ||
    (blob instanceof File && blob.name ? blob.name : null) ||
    "note";
  const name = safeAudioFileName(original, blob.type);
  const type = mimeForAudio(original, blob.type);
  return makeFile([blob], name, type);
}

/**
 * Detach a picker File from `<input type=file>` before clearing the input.
 * Safari iOS invalidates `input.files[0]` when `input.value = ""` — without a
 * byte copy the import "flashes" then the Blob reads empty / fails.
 */
/** iOS pickers often omit MIME — fix name/type from magic bytes (head only). */
export async function sniffPickedAudioMeta(
  file: File,
  headBytes?: ArrayBuffer,
): Promise<{ name: string; type: string }> {
  let name = file.name?.trim() || "audio";
  let type = (file.type || "").split(";")[0]?.trim() || "";
  const head =
    headBytes ??
    (await file.slice(0, Math.min(file.size, 32)).arrayBuffer());
  const sniffed = sniffAudioExt(head);
  if (!type || type === "application/octet-stream") {
    if (sniffed === "wav") type = "audio/wav";
    else if (sniffed === "mp3") {
      type = "audio/mpeg";
      if (!/\.mp3$/i.test(name)) name = `${name}.mp3`;
    } else if (sniffed) {
      type = EXT_MIME[sniffed] || "application/octet-stream";
      if (!new RegExp(`\\.${sniffed}$`, "i").test(name)) {
        name = `${name}.${sniffed}`;
      }
    } else {
      type = "application/octet-stream";
    }
  }
  return { name, type };
}

/**
 * Wrap the picker File with sniffed name/MIME without copying bytes.
 * Call {@link ensureGatewayParts} (opaque slice) before clearing `<input value="">`.
 */
export async function attachSniffedMetaToPickedFile(file: File): Promise<File> {
  if (!file.size) {
    throw new Error("Fichier audio vide ou illisible (Safari). Réessayez.");
  }
  const { name, type } = await sniffPickedAudioMeta(file);
  return makeFile([file], name, type);
}

export async function snapshotPickedAudioFile(file: File): Promise<File> {
  const buf = await file.arrayBuffer();
  if (!buf.byteLength) {
    throw new Error("Fichier audio vide ou illisible (Safari). Réessayez.");
  }
  const copy = buf.slice(0);
  const { name, type } = await sniffPickedAudioMeta(file, copy);
  return makeFile([copy], name, type);
}

/** True on Safari / iOS WebKit (not Chrome-on-iOS branded as CriOS alone). */
export function isAppleWebKit(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|EdgiOS|Android/i.test(ua);
}

/**
 * Always copy bytes into a fresh File. Avoids:
 * - Safari FormData « expected pattern » on exotic names
 * - Node/undici crashes when re-streaming a consumed request Blob to OpenAI (502)
 */
export async function materializeAudioFile(
  blob: Blob,
  rawName?: string | null,
): Promise<File> {
  let original =
    rawName ||
    (blob instanceof File && blob.name ? blob.name : null) ||
    "note";
  try {
    const buf = await blob.arrayBuffer();
    if (!buf.byteLength) {
      throw new Error("empty");
    }
    // Detach from the source buffer (important for request body streams).
    const copy = buf.slice(0);
    // Force .wav when the payload is RIFF/WAVE (even without extension / wrong MIME).
    if (isRiffWaveHeader(copy)) {
      original = /\.wa(?:v|ve)$/i.test(original) ? original : `${original}.wav`;
      return makeFile([copy], "audio.wav", "audio/wav");
    }
    // Force .mp3 when payload is MPEG/ID3 (Plaud MP3 via iOS share).
    if (isMpegAudioHeader(copy)) {
      original = /\.mp3$/i.test(original) ? original : `${original}.mp3`;
      return makeFile([copy], "audio.mp3", "audio/mpeg");
    }
    // Magic sniff for m4a/flac/ogg/caf/webm when iOS omits MIME / extension.
    const sniffed = sniffAudioExt(copy);
    if (sniffed) {
      const type = EXT_MIME[sniffed] ?? "application/octet-stream";
      return makeFile([copy], `audio.${sniffed}`, type);
    }
    // .wave → treat as wav for Whisper / sidecar
    if (/\.wave$/i.test(original)) {
      original = original.replace(/\.wave$/i, ".wav");
    }
    const name = safeAudioFileName(original, blob.type);
    const type = mimeForAudio(original, blob.type);
    return makeFile([copy], name, type);
  } catch {
    return makeFile([blob], "audio.wav", "audio/wav");
  }
}

/** @deprecated alias — use {@link materializeAudioFile} */
export const buildUploadAudioFile = materializeAudioFile;
