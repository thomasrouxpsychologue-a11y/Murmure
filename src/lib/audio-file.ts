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
  if (t.includes("mpeg") || t.includes("mp3")) return "mp3";
  if (t.includes("mp4") || t.includes("m4a") || t.includes("aac")) return "m4a";
  if (t.includes("ogg") || t.includes("opus")) return "ogg";
  if (t.includes("wav") || t.includes("wave")) return "wav";
  if (t.includes("flac")) return "flac";
  if (t.includes("webm")) return "webm";
  if (t.includes("caf")) return "caf";
  if (t.includes("aiff") || t.includes("aif")) return "aiff";
  if (t.includes("amr")) return "amr";
  if (t.includes("3gpp") || t.includes("3gp")) return "3gp";
  return "";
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
  if (raw.startsWith("audio/")) return raw;
  if (raw === "video/mp4" || raw === "video/quicktime") return "audio/mp4";
  const ext = resolveAudioExt(name, mime);
  return EXT_MIME[ext] ?? "audio/wav";
}

/** True unless the browser clearly tagged a non-audio type. */
export function isAcceptableAudioPick(file: File): boolean {
  if (!file || file.size <= 0) return false;
  const t = (file.type || "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (t.startsWith("audio/")) return true;
  if (t === "video/mp4" || t === "video/quicktime") return true;
  if (t.startsWith("image/") || t.startsWith("text/") || t.includes("pdf") || t.includes("zip")) {
    return false;
  }
  if (!t || t === "application/octet-stream") return true;
  if (EXT_RE.test(file.name || "")) return true;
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
 * Always copy bytes into a fresh File. Avoids:
 * - Safari FormData « expected pattern » on exotic names
 * - Node/undici crashes when re-streaming a consumed request Blob to OpenAI (502)
 */
export async function materializeAudioFile(
  blob: Blob,
  rawName?: string | null,
): Promise<File> {
  const original =
    rawName ||
    (blob instanceof File && blob.name ? blob.name : null) ||
    "note";
  const name = safeAudioFileName(original, blob.type);
  const type = mimeForAudio(original, blob.type);
  try {
    const buf = await blob.arrayBuffer();
    if (!buf.byteLength) {
      throw new Error("empty");
    }
    // Detach from the source buffer (important for request body streams).
    const copy = buf.slice(0);
    return makeFile([copy], name, type);
  } catch {
    return makeFile([blob], "audio.wav", "audio/wav");
  }
}

/** @deprecated alias — use {@link materializeAudioFile} */
export const buildUploadAudioFile = materializeAudioFile;
