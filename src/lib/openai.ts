import { materializeAudioFile, safeAudioFileName, mimeForAudio } from "./audio-file";
import { prepareWhisperParts } from "./audio-chunk";
import { REQUEST_MAX_BYTES } from "./audio-limits";

/** Allow up to ~25 Mo single-shot Whisper calls. */
const WHISPER_TIMEOUT_MS = 120_000;

/** Strip quotes/whitespace that break Authorization headers. */
export function sanitizeApiKey(value: string | undefined | null): string {
  if (!value) return "";
  return value.trim().replace(/^["']+|["']+$/g, "").trim();
}

export function hasOpenAiKey(): boolean {
  return Boolean(sanitizeApiKey(process.env.OPENAI_API_KEY));
}

export function maxAudioBytes(): number {
  /** Per POST — large originals must be client/server-split first. */
  return REQUEST_MAX_BYTES;
}

/**
 * Build a raw multipart body. Avoids undici/File FormData streaming crashes
 * that surface as opaque host 502s with an HTML (non-JSON) body.
 */
function buildWhisperMultipart(
  bytes: Uint8Array,
  filename: string,
  mime: string,
): { body: Buffer; contentType: string } {
  const boundary = `----MurmureForm${Date.now().toString(16)}${Math.random().toString(16).slice(2, 8)}`;
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];

  const field = (name: string, value: string) => {
    parts.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  };

  const safeName = filename.replace(/[^\w.\-]+/g, "_") || "audio.mp3";
  parts.push(
    enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${mime}\r\n\r\n`,
    ),
  );
  parts.push(bytes);
  parts.push(enc.encode("\r\n"));
  field("model", "whisper-1");
  field("language", "fr");
  field("response_format", "json");
  parts.push(enc.encode(`--${boundary}--\r\n`));

  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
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
  const { body, contentType } = buildWhisperMultipart(bytes, name, type);

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), WHISPER_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": contentType,
      },
      body,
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
  opts?: { segmentSeconds?: number; forceSplit?: boolean },
): Promise<WhisperSmartResult> {
  const prepared = await prepareWhisperParts(file, opts);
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

/**
 * Fill a structured compte-rendu Markdown from a French transcript.
 */
export async function chatReportMarkdown(opts: {
  transcript: string;
  title?: string;
  kind: "seance" | "reunion" | "dipole";
  sections: string[];
  label: string;
  writingHints?: string[];
}): Promise<string> {
  const key = sanitizeApiKey(process.env.OPENAI_API_KEY);
  if (!key) {
    throw new Error("OPENAI_API_KEY missing");
  }
  const sectionList = opts.sections.map((s, i) => `${i + 1}. ${s}`).join("\n");
  const hints = (opts.writingHints ?? []).map((h) => `- ${h}`);
  // Réunion : discussion ~750 mots + listes → besoin de plus de tokens.
  const maxTokens = opts.kind === "reunion" ? 8000 : 4000;
  const transcriptBudget = opts.kind === "reunion" ? 20000 : 14000;
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      temperature: 0.2,
      max_tokens: maxTokens,
      messages: [
        {
          role: "system",
          content: [
            `Tu es le rédacteur de Murmure. On t’envoie le TEXTE BRUT d’une retranscription.`,
            `Tu proposes un résultat d’écriture : « ${opts.label} » en Markdown français.`,
            "Règles :",
            "- Réponds UNIQUEMENT en Markdown, sans préambule ni fences.",
            `- Commence par « # ${opts.label} ».`,
            "- Puis exactement ces sections H2, dans cet ordre, chacune remplie :",
            sectionList,
            "- Ton professionnel, français soigné ; ne pas inventer de faits absents du texte.",
            "- Si une info manque dans le texte brut, écris « Non précisé dans l’audio ».",
            "- N’ajoute pas d’autres sections H2.",
            ...(hints.length
              ? ["Consignes spécifiques à ce modèle :", ...hints]
              : [
                  "- Utilise des listes à puces quand c’est clair ; phrases courtes.",
                ]),
          ].join("\n"),
        },
        {
          role: "user",
          content: [
            opts.title?.trim() ? `Titre : ${opts.title.trim()}` : "Titre : Note",
            "",
            "Texte brut (retranscription) :",
            opts.transcript.slice(0, transcriptBudget),
          ].join("\n"),
        },
      ],
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Report error ${res.status}: ${detail.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  return (data.choices?.[0]?.message?.content ?? "").trim();
}

/**
 * Infer speakers from a French transcript and return Markdown diarization.
 * Labels: Locuteur 1, Locuteur 2… (or first names if clearly stated).
 */
export async function chatDiarizeMarkdown(
  transcript: string,
  title?: string,
): Promise<string> {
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
      temperature: 0.2,
      max_tokens: 3500,
      messages: [
        {
          role: "system",
          content: [
            "Tu produis une diarisation en Markdown à partir d’une transcription française.",
            "Règles :",
            "- Réponds UNIQUEMENT en Markdown, sans préambule.",
            "- Commence par `# Titre` (utilise le titre fourni s’il est donné).",
            "- Puis une section `## Diarisation`.",
            "- Découpe en tours de parole avec `### Locuteur 1`, `### Locuteur 2`, etc.",
            "- Si un prénom/rôle est clair dans le texte, utilise-le à la place (ex. `### Thomas`).",
            "- Conserve le contenu fidèlement ; ne résume pas ; pas d’invention.",
            "- Si un seul locuteur est probable, un seul `### Locuteur 1` suffit.",
          ].join("\n"),
        },
        {
          role: "user",
          content: [
            title?.trim() ? `Titre : ${title.trim()}` : "Titre : Note",
            "",
            "Transcription :",
            transcript.slice(0, 12000),
          ].join("\n"),
        },
      ],
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Diarize error ${res.status}: ${detail.slice(0, 200)}`);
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
