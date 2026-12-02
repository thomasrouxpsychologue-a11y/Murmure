/** Shared helpers so Safari/iOS FormData + Whisper get a safe name + MIME. */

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
};

export function extensionFromName(name: string | undefined | null): string {
  if (!name?.includes(".")) return "";
  return name.slice(name.lastIndexOf(".") + 1).toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function extensionFromMime(mime: string | undefined | null): string {
  const t = (mime ?? "").toLowerCase();
  if (t.includes("mpeg") || t.includes("mp3")) return "mp3";
  if (t.includes("mp4") || t.includes("m4a") || t.includes("aac")) return "m4a";
  if (t.includes("ogg") || t.includes("opus")) return "ogg";
  if (t.includes("wav")) return "wav";
  if (t.includes("flac")) return "flac";
  if (t.includes("webm")) return "webm";
  return "";
}

/** ASCII-safe basename for FormData (Safari throws on odd filenames). */
export function safeAudioFileName(
  rawName: string | undefined | null,
  mime: string | undefined | null,
): string {
  const ext =
    extensionFromName(rawName) ||
    extensionFromMime(mime) ||
    "wav";
  const base = (rawName ?? "note")
    .replace(/\.[^.]+$/, "")
    .normalize("NFKD")
    .replace(/[^\w.-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 80);
  return `${base || "note"}.${ext}`;
}

export function mimeForAudio(
  name: string | undefined | null,
  mime: string | undefined | null,
): string {
  const raw = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (raw.startsWith("audio/")) return raw;
  const ext = extensionFromName(name) || extensionFromMime(mime) || "wav";
  return EXT_MIME[ext] ?? "audio/wav";
}

/** Build a File Safari + Whisper accept (stable name, audio/* type). */
export function toWhisperFile(
  blob: Blob,
  rawName?: string | null,
): File {
  const name = safeAudioFileName(rawName || (blob instanceof File ? blob.name : null), blob.type);
  const type = mimeForAudio(name, blob.type);
  return new File([blob], name, { type, lastModified: Date.now() });
}
