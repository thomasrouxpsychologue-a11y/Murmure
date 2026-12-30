/**
 * OpenAI helpers for Murmure — text-only (report + optional text diarization).
 * Audio / Whisper live in the Interlocuteurs app, not here.
 */

/** Strip quotes/whitespace that break Authorization headers. */
export function sanitizeApiKey(value: string | undefined | null): string {
  if (!value) return "";
  return value.trim().replace(/^["']+|["']+$/g, "").trim();
}

export function hasOpenAiKey(): boolean {
  return Boolean(sanitizeApiKey(process.env.OPENAI_API_KEY));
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
            "Tu résumes une note de journal en français. Une ou deux phrases courtes, ton neutre, sans titre.",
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
 * Fill a structured compte-rendu Markdown from a French transcript / diarization.
 */
export async function chatReportMarkdown(opts: {
  transcript: string;
  title?: string;
  kind: "seance" | "reunion" | "dipole";
  sections: string[];
  label: string;
  writingHints?: string[];
  sessionDate?: string;
}): Promise<string> {
  const key = sanitizeApiKey(process.env.OPENAI_API_KEY);
  if (!key) {
    throw new Error("OPENAI_API_KEY missing");
  }
  const sectionList = opts.sections.map((s, i) => `${i + 1}. ${s}`).join("\n");
  const hints = (opts.writingHints ?? []).map((h) => `- ${h}`);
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
            `Tu es le rédacteur de Murmure. On t’envoie le TEXTE d’une diarisation (pas d’audio).`,
            `Tu proposes un résultat d’écriture : « ${opts.label} » en Markdown français.`,
            "Règles :",
            "- Réponds UNIQUEMENT en Markdown, sans préambule ni fences.",
            `- Commence par « # ${opts.label} ».`,
            "- Puis exactement ces sections H2, dans cet ordre, chacune remplie :",
            sectionList,
            "- Ton professionnel, français soigné ; ne pas inventer de faits absents du texte.",
            "- Si une info manque dans le texte, écris « Non précisé dans le texte ».",
            ...(opts.sessionDate && opts.sections.includes("Date")
              ? ["- Section « Date » : reprends la date de l’enregistrement fournie, sauf si le texte donne explicitement une autre date pour cette séance."]
              : []),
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
            ...(opts.sessionDate ? [`Date de l’enregistrement : ${opts.sessionDate}`] : []),
            "",
            "Texte (diarisation / retranscription) :",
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
 * Infer speakers from a French transcript (text windows).
 * Processes the FULL text in overlapping windows — no silent truncation.
 */
export async function chatDiarizeMarkdown(
  transcript: string,
  title?: string,
): Promise<string> {
  const key = sanitizeApiKey(process.env.OPENAI_API_KEY);
  if (!key) {
    throw new Error("OPENAI_API_KEY missing");
  }

  const full = transcript.trim();
  const WINDOW = 12000;
  const OVERLAP = 800;
  const chunks: string[] = [];
  if (full.length <= WINDOW) {
    chunks.push(full);
  } else {
    for (let i = 0; i < full.length; i += WINDOW - OVERLAP) {
      chunks.push(full.slice(i, i + WINDOW));
      if (i + WINDOW >= full.length) break;
    }
  }

  const partials: string[] = [];
  for (let c = 0; c < chunks.length; c++) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        temperature: 0.1,
        max_tokens: 4000,
        messages: [
          {
            role: "system",
            content: [
              "Tu produis une diarisation ULTRA PRÉCISE en Markdown à partir d’une transcription française.",
              "Règles :",
              "- Réponds UNIQUEMENT en Markdown, sans préambule.",
              c === 0
                ? "- Commence par `# Titre` puis `## Diarisation`."
                : "- Continue uniquement avec des `### Locuteur N` (pas de nouveau titre).",
              "- Découpe tour par tour : `### Locuteur 1`, `### Locuteur 2`, …",
              "- Si un prénom/rôle est EXPLICITE dans le texte, utilise-le (`### Thomas`).",
              "- Chaque changement de locuteur = nouveau heading ; fusionne les tours consécutifs du même.",
              "- Conserve le texte intégralement (pas de résumé, pas d’omission, pas d’invention).",
              "- Sois strict sur qui parle : indices de style, questions/réponses, appellations.",
              chunks.length > 1
                ? `- Partie ${c + 1}/${chunks.length} — garde la même numérotation de locuteurs.`
                : "",
            ]
              .filter(Boolean)
              .join("\n"),
          },
          {
            role: "user",
            content: [
              title?.trim() ? `Titre : ${title.trim()}` : "Titre : Note",
              "",
              "Transcription :",
              chunks[c],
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
    partials.push((data.choices?.[0]?.message?.content ?? "").trim());
  }

  if (partials.length === 1) return partials[0]!;
  const head = partials[0]!;
  const rest = partials
    .slice(1)
    .map((p) =>
      p
        .replace(/^#\s[^\n]+\n+/m, "")
        .replace(/^##\s+Diarisation\s*\n+/im, "")
        .trim(),
    )
    .filter(Boolean)
    .join("\n\n");
  return `${head.trim()}\n\n${rest}`.trim();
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
