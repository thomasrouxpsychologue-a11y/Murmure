/**
 * Audio format sniffing and display names for picked files.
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
  wma: "audio/x-ms-wma",
  oga: "audio/ogg",
  mka: "audio/x-matroska",
  mkv: "video/x-matroska",
  mov: "video/quicktime",
  m4b: "audio/mp4",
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
  // Layer bits 00 are reserved in MPEG audio and mark AAC ADTS.
  return u8[0] === 0xff && (u8[1]! & 0xe0) === 0xe0 && (u8[1]! & 0x06) !== 0;
}

export function isAdtsHeader(bytes: ArrayBuffer | Uint8Array): boolean {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return u8.length >= 2 && u8[0] === 0xff && (u8[1]! & 0xf6) === 0xf0;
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
  if (isAdtsHeader(u8)) return "aac";
  const tag = (o: number) => String.fromCharCode(...u8.subarray(o, o + 4));
  if (u8.length >= 12 && tag(0) === "FORM" && /^AIF[FC]$/.test(tag(8))) return "aiff";
  if (u8.length >= 6 && String.fromCharCode(...u8.subarray(0, 5)) === "#!AMR") return "amr";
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
  if (t === "video/mp4" || t === "video/quicktime" || t === "video/webm" || t === "video/x-matroska") return true;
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
 * Slice it before clearing `<input value="">`.
 */
export async function attachSniffedMetaToPickedFile(file: File): Promise<File> {
  if (!file.size) {
    throw new Error("Fichier audio vide ou illisible (Safari). Réessayez.");
  }
  const { name, type } = await sniffPickedAudioMeta(file);
  return makeFile([file], name, type);
}

/** True on Safari / iOS WebKit (not Chrome-on-iOS branded as CriOS alone). */
export function isAppleWebKit(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|EdgiOS|Android/i.test(ua);
}
