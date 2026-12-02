import { materializeAudioFile, safeAudioFileName, mimeForAudio } from "./audio-file";
import { prepareWhisperParts } from "./audio-chunk";
import { UPLOAD_MAX_BYTES } from "./audio-limits";

const WHISPER_TIMEOUT_MS = 90_000;

/** Strip quotes/whitespace that break Authorization headers. */
export function sanitizeApiKey(value: string | undefined | null): string {
  if (!value) return "";
  return value.trim().replace(/^["']+|["']+$/g, "").trim();
}

export function hasOpenAiKey(): boolean {
  return Boolean(sanitizeApiKey(process.env.OPENAI_API_KEY));
}

export function maxAudioBytes(): number {
  return UPLOAD_MAX_BYTES;
}

export async function whisperTranscribe(file: File): Promise<string> {
  const key = sanitizeApiKey(process.env.OPENAI_API_KEY);
  if (!key) {
    throw new Error("OPENAI_API_KEY missing");
  }

  // Fresh byte copy — never re-stream the inbound multipart Blob.
  const safe = await materializeAudioFile(file, file.name);
  if (!safe.size) {
    throw new Error("Fichier audio vide après normalisation.");
  }

  const name = safeAudioFileName(safe.name, safe.type) || "audio.wav";
  const type = mimeForAudio(name, safe.type);
  const bytes = new Uint8Array(await safe.arrayBuffer());
  const outbound = new File([bytes], name, { type });

  const form = new FormData();
  form.append("file", outbound);
  form.append("model", "whisper-1");
  form.append("language", "fr");
  form.append("response_format", "json");

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), WHISPER_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: ac.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("Whisper timeout: fichier trop long ou réseau lent.");
    }
    throw new Error(
      `Whisper réseau: ${err instanceof Error ? err.message : "échec de connexion"}`,
    );
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Whisper error ${res.status}: ${detail.slice(0, 280)}`);
  }

  const data = (await res.json()) as { text?: string };
  return (data.text ?? "").trim();
}

export type WhisperSmartResult = {
  text: string;
  chunked: boolean;
  parts: number;
  method: "none" | "ffmpeg" | "wav";
};

/** Découpe si besoin, transcrit chaque part, fusionne le texte. */
export async function whisperTranscribeSmart(
  file: File,
): Promise<WhisperSmartResult> {
  const prepared = await prepareWhisperParts(file);
  const texts: string[] = [];
  for (const part of prepared.parts) {
    texts.push(await whisperTranscribe(part));
  }
  return {
    text: texts.filter(Boolean).join("\n\n").trim(),
    chunked: prepared.chunked,
    parts: prepared.parts.length,
    method: prepared.method,
  };
}

export async function chatSummary(transcript: string): Promise<string> {
  const key = sanitizeApiKey(process.env.OPENAI_API_KEY);
  if (!key) {
    throw new Error("OPENAI_API_KEY missing");
  }
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      temperature: 0.3,
      max_tokens: 120,
      messages: [
        {
          role: "system",
          content:
            "Tu résumes un journal vocal en français. Une ou deux phrases courtes, ton neutre, sans titre.",
        },
        { role: "user", content: transcript.slice(0, 6000) },
      ],
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Summary error ${res.status}: ${detail.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  return (data.choices?.[0]?.message?.content ?? "").trim();
}

/** Simple per-process rate limit for paid routes. */
const buckets = new Map<string, { count: number; resetAt: number }>();

export function rateLimit(key: string, limit = 20, windowMs = 60_000): boolean {
  const now = Date.now();
  const cur = buckets.get(key);
  if (!cur || now >= cur.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (cur.count >= limit) return false;
  cur.count += 1;
  return true;
}
