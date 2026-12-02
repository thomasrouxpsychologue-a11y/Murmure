/**
 * Accept any original filename for display; always ship an ASCII-safe
 * File to FormData / Whisper (Safari iOS throws on odd names).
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
  // last segment after a dot, if it looks like an extension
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

/**
 * Strict ASCII basename for FormData / Whisper.
 * Original name may contain anything — never used as upload filename.
 */
export function safeAudioFileName(
  rawName: string | undefined | null,
  mime: string | undefined | null,
): string {
  const ext =
    extensionFromName(rawName) ||
    extensionFromMime(mime) ||
    "wav";

  const withoutExt = (rawName ?? "")
    .replace(EXT_RE, "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, ""); // strip combining accents

  // Only [A-Za-z0-9._-] — Safari FormData / File constructor are strict.
  let base = withoutExt
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 60);

  if (!base || !/^[A-Za-z0-9]/.test(base)) {
    base = `audio_${Date.now().toString(36)}`;
  }

  return `${base}.${ext}`;
}

export function mimeForAudio(
  name: string | undefined | null,
  mime: string | undefined | null,
): string {
  const raw = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (raw.startsWith("audio/")) return raw;
  // iOS sometimes labels m4a as video/mp4
  if (raw === "video/mp4" || raw === "video/quicktime") return "audio/mp4";
  const ext = extensionFromName(name) || extensionFromMime(mime) || "wav";
  return EXT_MIME[ext] ?? "audio/wav";
}

/** True unless the browser clearly tagged a non-audio type. */
export function isAcceptableAudioPick(file: File): boolean {
  if (!file || file.size <= 0) return false;
  const t = (file.type || "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (t.startsWith("audio/")) return true;
  if (t === "video/mp4" || t === "video/quicktime") return true; // m4a / voice memos
  if (t.startsWith("image/") || t.startsWith("text/") || t.includes("pdf") || t.includes("zip")) {
    return false;
  }
  // Empty / octet-stream / unknown: accept any name (incl. no extension).
  if (!t || t === "application/octet-stream") return true;
  if (EXT_RE.test(file.name || "")) return true;
  return false;
}

/** Build a File Safari + Whisper accept — never throws on exotic original names. */
export function toWhisperFile(blob: Blob, rawName?: string | null): File {
  const original =
    rawName ||
    (blob instanceof File && blob.name ? blob.name : null) ||
    "note";
  const name = safeAudioFileName(original, blob.type);
  const type = mimeForAudio(original, blob.type);
  try {
    return new File([blob], name, { type, lastModified: Date.now() });
  } catch {
    // Absolute fallback if the runtime still rejects the name/type.
    return new File([blob], `audio_${Date.now().toString(36)}.wav`, {
      type: "audio/wav",
      lastModified: Date.now(),
    });
  }
}
