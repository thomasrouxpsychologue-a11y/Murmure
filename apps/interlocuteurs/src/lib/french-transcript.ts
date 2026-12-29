/**
 * Put a French transcript onto the speaker turns found by the diarization model.
 *
 * gpt-4o-transcribe-diarize often renders real French speech in English even
 * with language=fr, so its segments only supply speakers and timing. The words
 * come from a separate French transcription of the same audio.
 */

import type { DiarizedSegment } from "./openai";

const FRENCH = new Set(
  "le la les et est sont vous votre nous ils ce cette avec pour des du une que qui pas mais dans je mon il elle au aux sur c'est j'ai n'est qu'il d'un d'une oui alors donc bien très ça aussi être avoir fait".split(" "),
);
const ENGLISH = new Set(
  "the and is are was were you your we our they this that with have has for of to it in be not but what so do my there which would can will about from it's don't uh um yeah well because".split(" "),
);

function keyOf(w: string): string {
  return w
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Words of a transcript; detached punctuation stays with the word before it. */
export function transcriptWords(text: string): string[] {
  const out: string[] = [];
  for (const w of text.trim().split(/\s+/)) {
    if (!w) continue;
    if (!keyOf(w) && out.length) out[out.length - 1] += ` ${w}`;
    else out.push(w);
  }
  return out;
}

function languageCounts(text: string): { fr: number; en: number } {
  let fr = 0;
  let en = 0;
  for (const raw of text.toLowerCase().replace(/’/g, "'").split(/[^\p{L}']+/u)) {
    if (FRENCH.has(raw)) fr++;
    if (ENGLISH.has(raw)) en++;
  }
  return { fr, en };
}

/** Whether a text reads as French. */
export function looksFrench(text: string): boolean {
  const { fr, en } = languageCounts(text);
  return fr > en;
}

/** Further French words, used only to judge a translated passage. */
const MORE_FRENCH = new Set(
  "un tu te ta ton tes ma mes sa son ses leur leurs y en moi toi lui eux quoi quand comme où ou donc ni si suis es sommes êtes ai avons avez ont était étaient sera vais va vont veux veut peux peut faut fais font dit dire mets mettre genre voilà ouais ben bah hein euh bon là ici trop peu rien tout tous toute toutes même encore déjà jamais toujours chez sans sous entre depuis pendant vers enfin après avant parce puisque alors celui celle ceux cet ces mon notre nos vos".split(" "),
);
/** Lowercase words that join the capitalised words of a title. */
const TITLE_JOINERS = new Set("of the to in and for with a an on at de du des la le les et".split(" "));
const ELISION = /^(?:[cdjlmnst]|qu|jusqu|lorsqu|puisqu)'\p{L}/u;

function isFrenchWord(w: string): boolean {
  return FRENCH.has(w) || MORE_FRENCH.has(w) || ELISION.test(w) || (/[àâçèêëîïôùûœ]/.test(w) && !ENGLISH.has(w));
}

/**
 * Whether a passage still looks like another language after translation.
 * Capitalised runs such as titles and names ("Game of Thrones", "The Voice")
 * are left out, so they cannot outweigh the French around them.
 */
export function looksForeign(text: string): boolean {
  const clean = text.replace(/’/g, "'");
  const words = clean.match(/[\p{L}\p{M}]+(?:'[\p{L}\p{M}]+)*/gu) ?? [];
  if (!words.length) return false;
  const lower = words.map((w) => w.toLowerCase());
  const other = words.filter((w) => /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(w)).length;
  const cap = words.map((w, i) => /^\p{Lu}/u.test(w) && lower[i] !== "i" && !lower[i]!.startsWith("i'") && (lower[i] === "the" || !ENGLISH.has(lower[i]!)));

  // A title is a run of capitalised words, possibly joined by short lowercase ones.
  const title = new Array<boolean>(words.length).fill(false);
  for (let i = 0; i < words.length; i++) {
    if (!cap[i]) continue;
    let j = i + 1;
    while (j < words.length && !cap[j] && j - i <= 2 && TITLE_JOINERS.has(words[j]!)) j++;
    if (j < words.length && cap[j]) title.fill(true, i, j + 1);
  }
  // An all-caps or fully title-cased sentence is not a title inside a sentence.
  const titled = title.filter(Boolean).length;
  const skip = titled <= words.length * 0.7;

  let fr = 0;
  let en = 0;
  let counted = 0;
  lower.forEach((w, i) => {
    if (skip && title[i]) return;
    counted++;
    if (isFrenchWord(w)) fr++;
    else if (ENGLISH.has(w)) en++;
  });
  if (other) return fr === 0 || other > counted / 2;
  return en >= 2 && en > fr;
}

/** Sentences of a transcript, each a run of whole words. */
export function transcriptSentences(text: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  for (const w of transcriptWords(text)) {
    cur.push(w);
    if (/[.?!…。！？]["»”)]?$/.test(w) || cur.length >= 60) {
      out.push(cur.join(" "));
      cur = [];
    }
  }
  if (cur.length) out.push(cur.join(" "));
  return out;
}

const FILLER = /^(u+h+|u+m+|h+m+|m+h+m+|m+|a+h+|o+h+|e+u+h+|e+h+|yeah|ok|okay)$/;

type Turn = { seg: DiarizedSegment; words: string[]; keys: string[]; weight: number; from: number };

function anchors(a: { key: string; pos: number }[], b: string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  const same = (i: number, j: number) =>
    a[i]!.key.length >= 3 && a[i]!.key === b[j] && Math.abs(a[i]!.pos - (j + 0.5) / m) <= 0.15;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = same(i, j) ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (same(i, j)) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  // An isolated match is weak unless the word is distinctive.
  return pairs.filter(([i, j], k) => {
    const near = (p?: [number, number]) => p && Math.abs(p[0] - i) <= 4 && Math.abs(p[1] - j) <= 4;
    return a[i]!.key.length >= 6 || near(pairs[k - 1]) || near(pairs[k + 1]);
  });
}

function punctuation(word: string): number {
  if (/[.?!…]["»”)]?$/.test(word)) return 2;
  if (/[,;:]$/.test(word)) return 1;
  return 0;
}

export type SentencePair = { source: string; french: string };

/** Move cuts made on the source words onto the matching translated sentences. */
function substitute(count: number, cuts: number[], pairs: SentencePair[]): { words: string[]; cuts: number[] } {
  const words: string[] = [];
  const map = new Array<number>(count + 1).fill(0);
  let from = 0;
  for (const p of pairs) {
    const a = transcriptWords(p.source).length;
    const b = transcriptWords(p.french);
    for (let k = 0; k <= a; k++) map[from + k] = words.length + Math.round((k / Math.max(1, a)) * b.length);
    words.push(...b);
    from += a;
  }
  return { words, cuts: cuts.map((c) => map[c] ?? words.length) };
}

/**
 * Replace each segment's text with its share of `french`.
 * Shared words anchor the split; elsewhere the split follows speaking time.
 */
export function withFrenchText(segments: DiarizedSegment[], french: string, translated?: SentencePair[]): DiarizedSegment[] {
  const words = transcriptWords(french);
  if (!segments.length || !words.length) return [];
  const keys = words.map(keyOf);

  const turns: Turn[] = [...segments]
    .sort((x, y) => (x.start ?? 0) - (y.start ?? 0))
    .map((seg) => {
      const w = transcriptWords(seg.text);
      const k = w.map(keyOf);
      const span = Math.max(0, (seg.end ?? 0) - (seg.start ?? 0));
      const timed = seg.start != null && seg.end != null;
      const filler = (k.every((x) => !x || FILLER.test(x)) && span < 1) || (timed && span < 0.3 && k.length <= 2);
      // Speaking time, damped by how much the diarizer heard there.
      const weight = filler ? 0 : 0.7 * Math.max(span, 0.1) + 0.3 * (w.length / 2.5);
      return { seg, words: w, keys: k, weight, from: 0 };
    });
  let total = turns.reduce((s, t) => s + t.weight, 0);
  if (total <= 0) {
    for (const t of turns) t.weight = 1;
    total = turns.length;
  }
  let acc = 0;
  const heard: { key: string; pos: number }[] = [];
  for (const t of turns) {
    t.from = acc / total;
    if (t.weight > 0) {
      t.keys.forEach((key, i) => heard.push({ key, pos: (acc + (t.weight * (i + 0.5)) / t.keys.length) / total }));
    }
    acc += t.weight;
  }

  const points: [number, number][] = [[0, 0]];
  for (const [i, j] of anchors(heard, keys)) points.push([heard[i]!.pos, j + 0.5]);
  points.push([1, words.length]);

  const indexAt = (pos: number): { at: number; gap: number } => {
    let k = 1;
    while (k < points.length - 1 && points[k]![0] < pos) k++;
    const [p0, i0] = points[k - 1]!;
    const [p1, i1] = points[k]!;
    const r = p1 > p0 ? (pos - p0) / (p1 - p0) : 0;
    return { at: i0 + r * (i1 - i0), gap: i1 - i0 };
  };

  const cuts: number[] = [0];
  for (let t = 1; t < turns.length; t++) {
    const prev = cuts[t - 1]!;
    if (turns[t - 1]!.weight === 0) {
      cuts.push(prev);
      continue;
    }
    const { at, gap } = indexAt(turns[t]!.from);
    let cut = Math.round(at);
    const before = turns[t - 1]!;
    const after = turns.slice(t).find((x) => x.weight > 0);
    const speakerChange = after != null && after.seg.speaker !== before.seg.speaker;
    const room = Math.floor((Math.min(before.weight, after?.weight ?? before.weight) / total) * words.length / 2);
    const reach = Math.min(speakerChange ? 6 : 3, Math.max(speakerChange ? 2 : 0, Math.floor(gap / 4)), room);
    if (reach >= 1) {
      let best = cut;
      let score = 0;
      for (let c = Math.max(prev + 1, cut - reach); c <= Math.min(words.length - 1, cut + reach); c++) {
        const p = punctuation(words[c - 1]!);
        if (!p) continue;
        const s = (speakerChange ? p * 2.5 : p) - Math.abs(c - at) * 0.5;
        if (s > score) {
          score = s;
          best = c;
        }
      }
      cut = best;
    }
    cuts.push(Math.min(words.length, Math.max(prev, cut)));
  }
  cuts.push(words.length);
  for (let t = turns.length - 1; t > 0 && turns[t]!.weight === 0; t--) cuts[t] = words.length;

  const target = translated ? substitute(words.length, cuts, translated) : { words, cuts };
  const out: DiarizedSegment[] = [];
  turns.forEach((t, i) => {
    const text = target.words.slice(target.cuts[i], target.cuts[i + 1]).join(" ");
    if (text) out.push({ ...t.seg, text });
  });
  return out;
}
