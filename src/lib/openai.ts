import { toWhisperFile } from "./audio-file";

const MAX_AUDIO_BYTES = 24 * 1024 * 1024; // under Whisper 25 MB limit

export function hasOpenAiKey(): boolean {
  return Boolean(process.env.OPENAI_API_KEY?.trim());
}

export function maxAudioBytes(): number {
  return MAX_AUDIO_BYTES;
}

export async function whisperTranscribe(file: File): Promise<string> {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) {
    throw new Error("OPENAI_API_KEY missing");
  }
  const safe = toWhisperFile(file, file.name);
  const bytes = await safe.arrayBuffer();
  const blob = new Blob([bytes], { type: safe.type || "audio/wav" });
  const form = new FormData();
  // Node FormData: Blob + explicit ASCII filename (required by Whisper).
  form.append("file", blob, safe.name || "audio.wav");
  form.append("model", "whisper-1");
  form.append("language", "fr");
  form.append("response_format", "json");

  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Whisper error ${res.status}: ${detail.slice(0, 200)}`);
  }

  const data = (await res.json()) as { text?: string };
  return (data.text ?? "").trim();
}

export async function chatSummary(transcript: string): Promise<string> {
  const key = process.env.OPENAI_API_KEY?.trim();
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
