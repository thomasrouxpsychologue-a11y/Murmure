import { materializeAudioFile, safeAudioFileName, mimeForAudio } from "./audio-file";
import { REQUEST_MAX_BYTES } from "./audio-limits";
import {
  needsOpenAiNormalize,
  normalizeToPcmWav16k,
} from "./ffmpeg-normalize";

const WHISPER_TIMEOUT_MS = 120_000;

const DIARIZE_FIELDS = {
  model: "gpt-4o-transcribe-diarize",
  response_format: "diarized_json",
  chunking_strategy: "auto",
  language: "fr",
  // Bias ASR toward French clinical dialogue (Plaud séances).
  prompt:
    "Entretien clinique en français entre un thérapeute et un patient. Transcrire fidèlement, sans résumer, en distinguant clairement les locuteurs.",
  temperature: "0",
} as const;

export function sanitizeApiKey(value: string | undefined | null): string {
  if (!value) return "";
  return value.trim().replace(/^["']+|["']+$/g, "").trim();
}

export function hasOpenAiKey(): boolean {
  return Boolean(sanitizeApiKey(process.env.OPENAI_API_KEY));
}

export function maxAudioBytes(): number {
  return REQUEST_MAX_BYTES;
}

function buildAudioMultipart(
  bytes: Uint8Array,
  filename: string,
  mime: string,
  fields: Record<string, string>,
): { body: Buffer; contentType: string } {
  const boundary = `----InterlocuteursForm${Date.now().toString(16)}${Math.random().toString(16).slice(2, 8)}`;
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
  for (const [k, v] of Object.entries(fields)) {
    field(k, v);
  }
  parts.push(enc.encode(`--${boundary}--\r\n`));

  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export type DiarizedSegment = {
  speaker: string;
  text: string;
  start?: number;
  end?: number;
  /** 0–1 when the API exposes a score. */
  confidence?: number;
};

type DiarizeApiJson = {
  text?: string;
  segments?: {
    speaker?: string;
    text?: string;
    start?: number;
    end?: number;
    confidence?: number;
    avg_logprob?: number;
  }[];
};

function parseDiarizeResponse(data: DiarizeApiJson): {
  text: string;
  segments: DiarizedSegment[];
} {
  const segments: DiarizedSegment[] = (data.segments ?? [])
    .map((s) => {
      let confidence: number | undefined;
      if (typeof s.confidence === "number" && Number.isFinite(s.confidence)) {
        confidence = Math.min(1, Math.max(0, s.confidence));
      } else if (
        typeof s.avg_logprob === "number" &&
        Number.isFinite(s.avg_logprob)
      ) {
        // Map typical Whisper logprob (~-1..0) into a soft 0–1 confidence.
        confidence = Math.min(1, Math.max(0, 1 + s.avg_logprob / 2));
      }
      return {
        speaker: (s.speaker || "A").trim() || "A",
        text: (s.text || "").trim(),
        start: typeof s.start === "number" ? s.start : undefined,
        end: typeof s.end === "number" ? s.end : undefined,
        confidence,
      };
    })
    .filter((s) => s.text);

  const text =
    (data.text ?? "").trim() ||
    segments
      .map((s) => s.text)
      .filter(Boolean)
      .join(" ")
      .trim();

  return { text, segments };
}

async function postDiarize(
  key: string,
  bytes: Uint8Array,
  name: string,
  type: string,
): Promise<Response> {
  const { body, contentType } = buildAudioMultipart(bytes, name, type, {
    ...DIARIZE_FIELDS,
  });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), WHISPER_TIMEOUT_MS);
  try {
    return await fetch("https://api.openai.com/v1/audio/transcriptions", {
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
      throw new Error("Diarisation vocale timeout.");
    }
    throw new Error(
      `Diarisation réseau: ${err instanceof Error ? err.message : "échec"}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Voice-based speaker diarization via gpt-4o-transcribe-diarize.
 * Always ffmpeg-normalizes to PCM WAV mono 16 kHz unless already target PCM
 * (MP3 included — never send raw MPEG frame-slices to OpenAI).
 */
export async function whisperTranscribeDiarized(
  file: File,
): Promise<{ text: string; segments: DiarizedSegment[] }> {
  const key = sanitizeApiKey(process.env.OPENAI_API_KEY);
  if (!key) {
    throw new Error("OPENAI_API_KEY missing");
  }

  const safe = await materializeAudioFile(file, file.name);
  if (!safe.size) {
    throw new Error("Fichier audio vide après normalisation.");
  }

  let name = safeAudioFileName(safe.name, safe.type) || "audio.wav";
  let type = mimeForAudio(name, safe.type);
  let bytes = new Uint8Array(await safe.arrayBuffer());
  let alreadyNormalized = false;
  const lookedLikeMp3 =
    /\.mp3$/i.test(name) ||
    type.includes("mpeg") ||
    (bytes.length >= 3 &&
      ((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
        (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)));

  // MP3 / M4A / FLAC / stereo WAV / … → PCM WAV mono 16 kHz before OpenAI.
  if (needsOpenAiNormalize(bytes, name, type)) {
    try {
      const converted = await normalizeToPcmWav16k(bytes, name);
      if (converted) {
        bytes = new Uint8Array(converted.bytes);
        name = converted.filename;
        type = converted.mime;
        alreadyNormalized = true;
      }
    } catch (err) {
      if (lookedLikeMp3) {
        throw new Error(
          `Impossible de convertir ce MP3 en WAV (ffmpeg). Réexportez en WAV mono 16 kHz depuis Plaud, ou vérifiez que le fichier n’est pas tronqué. (${err instanceof Error ? err.message.slice(0, 120) : "échec"})`,
        );
      }
      throw err;
    }
  }

  let res = await postDiarize(key, bytes, name, type);

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    const clipped = detail.slice(0, 280);
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        "Clé OpenAI refusée (401/403). Vérifiez OPENAI_API_KEY dans les secrets Cursor.",
      );
    }
    if (res.status === 429) {
      throw new Error(
        "OpenAI saturé ou quota atteint (429). Réessayez dans une minute.",
      );
    }
    if (res.status === 413) {
      throw new Error(
        "Partie audio trop lourde pour OpenAI (413). Réessayez avec un fichier plus court, ou laissez le découpage local le réduire.",
      );
    }
    if (/invalid.?file|could not be decoded|unsupported|format/i.test(clipped)) {
      // Force ffmpeg once more if we somehow skipped normalize.
      if (!alreadyNormalized) {
        try {
          const converted = await normalizeToPcmWav16k(bytes, name);
          if (converted) {
            res = await postDiarize(
              key,
              converted.bytes,
              converted.filename,
              converted.mime,
            );
            if (res.ok) {
              return parseDiarizeResponse((await res.json()) as DiarizeApiJson);
            }
          }
        } catch {
          /* fall through */
        }
      }
      if (lookedLikeMp3) {
        throw new Error(
          `OpenAI n’a pas pu lire ce MP3 après ffmpeg. Réexportez en WAV mono 16 kHz depuis Plaud. Détail OpenAI : ${clipped || "format invalide"}`,
        );
      }
      throw new Error(
        `Ce fichier ne semble pas être un audio lisible. Importez un WAV, MP3, M4A, AAC, ALAC, FLAC, OGG, CAF ou WEBM. Détail : ${clipped || "format invalide"}`,
      );
    }
    throw new Error(
      `Échec diarisation OpenAI (${res.status}). ${clipped || "Réessayez avec un autre fichier audio."}`,
    );
  }

  return parseDiarizeResponse((await res.json()) as DiarizeApiJson);
}

/** Map letter speakers (A, B…) to Locuteur 1, 2… and merge consecutive same speaker. */
export function segmentsToSpeakerTurns(
  segments: DiarizedSegment[],
): { speaker: string; text: string }[] {
  const keyToIndex = new Map<string, number>();
  let next = 1;
  const labelFor = (raw: string) => {
    const trimmed = raw.trim() || "A";
    if (
      trimmed.length > 2 &&
      !/^\d+:[A-Za-z0-9_-]+$/.test(trimmed) &&
      !/^[A-Z]$/.test(trimmed) &&
      !/^SPEAKER[_\s]?\d+$/i.test(trimmed)
    ) {
      return trimmed;
    }
    const key = trimmed.toUpperCase();
    let idx = keyToIndex.get(key);
    if (!idx) {
      idx = next++;
      keyToIndex.set(key, idx);
    }
    return `Locuteur ${idx}`;
  };

  const turns: { speaker: string; text: string }[] = [];
  for (const seg of segments) {
    const speaker = labelFor(seg.speaker);
    const text = seg.text.trim();
    if (!text) continue;
    const last = turns[turns.length - 1];
    if (last && last.speaker === speaker) {
      last.text = `${last.text} ${text}`.trim();
    } else {
      turns.push({ speaker, text });
    }
  }
  return turns;
}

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
