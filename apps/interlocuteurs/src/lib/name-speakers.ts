/**
 * Give detected voices the names of the people present.
 *
 * Clues come from what is said: someone introducing themselves, someone
 * addressing another person by name, and the fact that people rarely speak
 * of themselves by name. A voice whose name stays uncertain keeps its
 * anonymous label.
 */

import { resultToTurns, withSpeakerLabels } from "./diarization-build";
import type { DiarizationResult } from "./diarization-types";
import { transcriptWords } from "./french-transcript";
import { nameKey } from "./import-options";

type NameTurn = { speaker: string; text: string; start: number; end: number };

const SELF = 4;
const ANSWER = 2;
const REPLY = 1.5;
const LOOSE = 1;
const NOT_SELF = 3;
const MENTION = 1.5;
/** Evidence needed to name a voice. */
const ACCEPT = 2;
/** Lead needed over every competing pairing. */
const MARGIN = 1;
/** Longest pause for the next turn to count as an answer. */
const ANSWER_GAP_SEC = 6;
/** Turns this short are often a nod that does not take the floor. */
const NOD_WORDS = 2;

const TITLES = new Set(["m", "mr", "mme", "mlle", "monsieur", "madame", "mademoiselle", "dr", "docteur", "docteure", "pr", "professeur", "maitre", "me"]);
/** First names that are also everyday words: only trusted when written as a name. */
const COMMON = new Set(
  "pierre rose claire france marine aurore olive prune iris jade ambre perle violette capucine marguerite blanche constance prudence victoire aime desir celeste ange joy chance max lou loup ours cerise fleur ocean soleil".split(" "),
);

const set = (s: string) => new Set(s.split(" "));
const GREET = set("bonjour bonsoir salut coucou hello allo rebonjour bienvenue adieu");
const REACT = set("merci bravo felicitations pardon desole desolee exactement absolument effectivement voila oui non ouais ok okay accord parfait super genial entendu compris evidemment certes");
const CALL = set("ecoute ecoutez dis dites allez tiens tenez attends attendez regarde regardez voyons alors eh he hein");
const THIRD_BEFORE = set("avec chez pour par sans selon comme que qu de d du des sur contre entre vers depuis quand lorsque si car parce");
const THIRD_AFTER = set("a avait aura aurait est etait sera serait va allait vient venait peut pouvait doit devait veut voulait fait faisait sait savait pense pensait m nous l s n y aussi elle il qui");
const SECOND = set("tu toi te t ton ta tes vous votre vos");
const INVITE = /(^| )(et toi|et vous|a toi|a vous|vas y|allez y|a ton tour|a votre tour|je te laisse la parole|je vous laisse la parole|la parole a|la parole est a|je passe la parole a|ton avis|votre avis)$/;
const HANDOVER = /(^| )(la parole a|la parole est a|passe la parole a|laisse la parole a|donne la parole a|c est au tour de|c est maintenant au tour de)$/;
const HANDS_TO = /(^| )(vais|va|allons|allez) (maintenant |donc )?laisser$/;
const JUST_SAID = /(^| )(ce que vient de dire|ce que vient d expliquer|comme vient de le dire|comme vient de dire|comme vient de l expliquer|pour rebondir sur ce qu a dit|pour completer ce qu a dit)$/;

type Tok = { raw: string; key: string; parts: string[]; cap: boolean };

function tokens(text: string): Tok[] {
  return transcriptWords(text).map((raw) => {
    const key = nameKey(raw);
    return { raw, key, parts: key ? key.split(" ") : [], cap: /^[^\p{L}]*\p{Lu}/u.test(raw) };
  });
}

const endsSentence = (t: Tok) => /[.?!…]["»”)]?$/.test(t.raw) && !(TITLES.has(t.key) && t.key.length <= 4 && t.raw.endsWith("."));
const comma = (t: Tok) => /[,;:–—]$/.test(t.raw);

function oneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1 || a[0] !== b[0]) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
}

type Alias = { person: number; words: string[]; titled: boolean };

/** Ways each listed person may be called in speech. */
function aliases(people: string[]): Alias[] {
  const out: Alias[] = [];
  const add = (person: number, words: string[], titled = false) => {
    if (words.length && words.join("").length >= 2) out.push({ person, words, titled });
  };
  people.forEach((name, person) => {
    // "Claire (thérapeute)": the aside is not spoken.
    const spoken = name.replace(/\(.*?\)/g, " ").trim() || name;
    const chunks = spoken.split(/\s+/).map(nameKey).filter(Boolean);
    const titled = chunks.length > 1 && TITLES.has(chunks[0]!);
    const core = titled ? chunks.slice(1) : chunks;
    add(person, core.join(" ").split(" "));
    if (core.length > 1) {
      if (!titled) add(person, core[0]!.split(" "));
      add(person, core.at(-1)!.split(" "), true);
    }
  });
  // A first name two people share identifies neither.
  const owners = new Map<string, Set<number>>();
  for (const a of out) {
    const k = a.words.join(" ");
    owners.set(k, (owners.get(k) ?? new Set()).add(a.person));
  }
  return out
    .filter((a) => owners.get(a.words.join(" "))!.size === 1)
    .sort((a, b) => b.words.length - a.words.length);
}

type Hit = { person: number; from: number; to: number; titled: boolean };

function findNames(toks: Tok[], list: Alias[]): Hit[] {
  const hits: Hit[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (!t.parts.length) continue;
    // "qu'Anne", "d'Inès": an elided word may precede the name.
    const lead = t.parts.length > 1 && /^(d|qu|l|jusqu|lorsqu|puisqu)$/.test(t.parts[0]!) ? 1 : 0;
    let found: Hit | null = null;
    for (const fuzzy of [false, true]) {
      for (const a of list) {
        if (fuzzy && (a.words.length > 1 || a.words[0]!.length < 6 || !t.cap)) continue;
        const prev = toks[i - 1];
        const titled = Boolean(prev && TITLES.has(prev.key) && !comma(prev) && lead === 0);
        if (a.titled && !titled) continue;
        let k = 0;
        let j = i;
        let ok = true;
        while (k < a.words.length) {
          const cur = toks[j];
          if (!cur || !cur.parts.length) {
            ok = false;
            break;
          }
          for (const p of j === i ? cur.parts.slice(lead) : cur.parts) {
            const w = a.words[k];
            if (w === undefined || !(p === w || (fuzzy && oneEdit(p, w)))) {
              ok = false;
              break;
            }
            k++;
          }
          if (!ok) break;
          if (k < a.words.length) {
            if (comma(cur) || endsSentence(cur)) {
              ok = false;
              break;
            }
            j++;
          }
        }
        if (!ok) continue;
        if (!t.cap && !titled && a.words.length === 1 && (COMMON.has(a.words[0]!) || a.words[0]!.length < 4)) continue;
        found = { person: a.person, from: titled ? i - 1 : i, to: j, titled };
        break;
      }
      if (found) break;
    }
    if (found) {
      hits.push(found);
      i = found.to;
    }
  }
  return hits;
}

type Clue = { kind: "self" | "call" | "mention"; person: number; at: number; left: number; asks: boolean; reacts: boolean; greets: boolean; thanks?: boolean };

function cluesOf(turn: NameTurn, list: Alias[]): Clue[] {
  const toks = tokens(turn.text);
  const hits = findNames(toks, list);
  const out: Clue[] = [];
  for (const h of hits) {
    let s0 = h.from;
    while (s0 > 0 && !endsSentence(toks[s0 - 1]!)) s0--;
    let s1 = h.to;
    while (s1 < toks.length - 1 && !endsSentence(toks[s1]!)) s1++;
    const elided = toks[h.from]!.parts.length > 1 && !h.titled && /^(d|qu|l|jusqu|lorsqu|puisqu)['’]/i.test(toks[h.from]!.raw) ? toks[h.from]!.parts[0]! : "";
    const beforeToks = toks.slice(s0, h.from);
    const before = [...beforeToks.flatMap((t) => t.parts), ...(elided ? [elided] : [])].join(" ");
    const afterToks = toks.slice(h.to + 1, s1 + 1);
    const after = afterToks.flatMap((t) => t.parts).join(" ");
    const last = toks[h.to]!;
    const prev = h.from > s0 ? toks[h.from - 1]! : null;
    const closed = comma(last) || endsSentence(last) || h.to === toks.length - 1;
    const opened = !prev || comma(prev);
    const prevKey = prev ? prev.key : "";
    const nextKey = afterToks[0]?.parts[0] ?? "";
    const sentence = toks.slice(s0, s1 + 1);
    const question = /\?["»”)]?$/.test(toks[s1]!.raw);
    const second = sentence.some((t) => t.parts.some((p) => SECOND.has(p)));
    const clue = (kind: Clue["kind"], extra: Partial<Clue> = {}) =>
      out.push({ kind, person: h.person, at: h.from, left: toks.length - 1 - h.to, asks: false, reacts: false, greets: false, ...extra });
    const tail = closed || /^(et|de|du|des|d|je|qui|votre|ton|ta|le|la|l)\b/.test(after);

    // "Il m'a dit : je m'appelle Paul" quotes someone else.
    const quoted =
      /(^| )(dit|disait|repondu|repond|demande|crie|lance|ecrit|genre)( que)? (bonjour |salut )?(je|moi|mon)\b/.test(before) ||
      beforeToks.slice(-6, -1).some((t) => /:$/.test(t.raw) && !/pr[ée]sente:$/i.test(t.raw));
    const self =
      !elided &&
      !quoted &&
      !h.titled &&
      (/(^| )(je m appelle|mon nom est|mon nom c est|mon prenom est|mon prenom c est|mon nom de famille est|on m appelle|appelez moi|appelle moi|je me presente|moi c est|moi je suis)$/.test(before) ||
        (/(^| )je suis$/.test(before) && tail) ||
        (/(^| )(ici|et moi|quant a moi)$/.test(before) && closed && beforeToks.length <= 3 && !question) ||
        (/(^| )c est$/.test(before) && /^(a l appareil|au telephone|qui vous parle|qui te parle)/.test(after)) ||
        (!before && /^(a l appareil|au telephone)/.test(after)));
    if (self && !question) {
      clue("self");
      continue;
    }
    if ((HANDOVER.test(before) && (closed || nextKey === "pour" || nextKey === "maintenant")) || (HANDS_TO.test(before) && /^(nous |vous |te |me )?(presenter|parler|commencer|expliquer|conclure|repondre|poursuivre|continuer|finir|terminer)/.test(after))) {
      clue("call", { asks: true });
      continue;
    }
    if (JUST_SAID.test(before) && h.from <= 12) {
      clue("call", { reacts: true });
      continue;
    }
    if (elided || (prev && !comma(prev) && THIRD_BEFORE.has(prevKey))) {
      clue("mention");
      continue;
    }
    const invite = INVITE.test(before);
    const greet = GREET.has(prevKey) || /(^| )(au revoir|a bientot|a demain|bonne journee|bonne soiree|bonne nuit)$/.test(before);
    const react = REACT.has(prevKey) || /(^| )(merci beaucoup|merci bien|merci a toi|merci a vous|tout a fait|bien sur|c est ca|excuse moi|excusez moi)$/.test(before);
    const call = CALL.has(prevKey) || /(^| )(dis moi|dites moi|toi|vous|ma chere|mon cher|chere|cher)$/.test(before);
    const thirdAfter = !closed && THIRD_AFTER.has(nextKey) && !/^à/i.test(afterToks[0]!.raw);
    const vocative =
      !thirdAfter &&
      ((invite && (closed || tail)) ||
        ((greet || react) && (closed || tail || SECOND.has(nextKey) || (react && nextKey === "pour"))) ||
        (call && closed) ||
        (opened && closed && (Boolean(prev) || (comma(last) && afterToks.length > 0 && (second || question)))) ||
        // Transcripts often drop the commas: "alors Nadia tu peux commencer".
        (/^(tu|est ce que (tu|vous)|qu est ce que (tu|vous)|peux tu|pouvez vous|vous (pouvez|voulez|pensez|avez|etes|savez|souhaitez))\b/.test(after) &&
          (opened || call || /^(bon|donc|ben|bah|euh|ok|okay|bien|maintenant|sinon|du coup|et)$/.test(before))) ||
        (closed && question && second && h.to === s1 && !/(^| )(a|et|ou|est|connaitre|connais|connaissez|vu|voir|vois|appelle|appeler|parler|parle|dit|dire)$/.test(before)));
    if (!vocative) {
      clue("mention");
      continue;
    }
    // "Camille, Paul et Léa" lists people.
    const listed = hits.some((o) => o !== h && Math.abs(o.from - h.from) <= 3 && o.from >= s0 && o.to <= s1);
    if (listed) {
      clue("mention");
      continue;
    }
    const reacts = !invite && (react || (!greet && !question && Boolean(prev) && REACT.has(beforeToks[0]?.key ?? "")));
    clue("call", { asks: invite || (question && !reacts), reacts, greets: greet, thanks: /(^| )(merci|merci beaucoup|merci bien|bravo|felicitations)$/.test(before) });
  }
  return out;
}

const wordCount = (t: NameTurn) => transcriptWords(t.text).length;

/** The neighbouring turn of another speaker, looking past a brief nod. */
function neighbour(turns: NameTurn[], i: number, dir: 1 | -1): NameTurn | null {
  const me = turns[i]!;
  let fallback: NameTurn | null = null;
  for (let j = i + dir, seen = 0; j >= 0 && j < turns.length && seen < 4; j += dir, seen++) {
    const o = turns[j]!;
    if (o.speaker === me.speaker) {
      if (wordCount(o) > NOD_WORDS) break;
      continue;
    }
    const gap = dir > 0 ? o.start - me.end : me.start - o.end;
    if (gap > ANSWER_GAP_SEC) break;
    if (wordCount(o) > NOD_WORDS) return o;
    fallback ??= o;
  }
  return fallback;
}

type NameEvidence = {
  speakers: string[];
  people: string[];
  /** score[speaker][person] */
  score: number[][];
};

export function nameEvidence(turns: NameTurn[], speakers: string[], people: string[]): NameEvidence {
  const list = aliases(people);
  const idx = new Map(speakers.map((s, i) => [s, i]));
  const score = speakers.map(() => people.map(() => 0));
  const add = (speaker: string, person: number, v: number) => {
    const i = idx.get(speaker);
    if (i !== undefined) score[i]![person]! += v;
  };
  const pair = speakers.length === 2;
  turns.forEach((turn, i) => {
    for (const c of cluesOf(turn, list)) {
      const me = idx.get(turn.speaker);
      if (me === undefined) continue;
      if (c.kind === "self") {
        add(turn.speaker, c.person, SELF);
        continue;
      }
      if (c.kind === "mention") {
        add(turn.speaker, c.person, -MENTION);
        continue;
      }
      add(turn.speaker, c.person, -NOT_SELF);
      if (pair) {
        add(speakers[1 - me]!, c.person, ANSWER);
        continue;
      }
      const next = neighbour(turns, i, 1);
      const prev = neighbour(turns, i, -1);
      if (c.reacts) {
        if (prev && c.at <= 8) add(prev.speaker, c.person, c.thanks && c.at <= 3 && wordCount(prev) >= 8 ? ANSWER : REPLY);
        else if (prev) add(prev.speaker, c.person, LOOSE / 2);
      } else if (c.asks) {
        if (next) add(next.speaker, c.person, c.left <= 25 ? ANSWER : LOOSE);
      } else if (c.greets) {
        if (next) add(next.speaker, c.person, LOOSE);
      } else if (next && c.left <= 12) {
        add(next.speaker, c.person, LOOSE);
      } else if (prev && c.at <= 6) {
        add(prev.speaker, c.person, LOOSE / 2);
      }
    }
  });
  return { speakers, people, score };
}

/**
 * Names for the voices that can be identified with confidence.
 * `complete` says the list holds everyone present.
 */
export function assignNames(ev: NameEvidence, complete: boolean): Record<string, string> {
  const { speakers, people, score } = ev;
  const S = speakers.length;
  const P = people.length;

  const given = new Map<number, number>();
  const taken = new Set<number>();
  for (;;) {
    let best: [number, number] | null = null;
    let top = -Infinity;
    for (let s = 0; s < S; s++) {
      if (given.has(s)) continue;
      for (let p = 0; p < P; p++) {
        if (taken.has(p)) continue;
        const v = score[s]![p]!;
        if (v < ACCEPT || v <= top) continue;
        let rival = 0;
        for (let q = 0; q < P; q++) if (q !== p && !taken.has(q)) rival = Math.max(rival, score[s]![q]!);
        for (let k = 0; k < S; k++) if (k !== s && !given.has(k)) rival = Math.max(rival, score[k]![p]!);
        if (v - rival < MARGIN) continue;
        top = v;
        best = [s, p];
      }
    }
    if (!best) break;
    given.set(best[0], best[1]);
    taken.add(best[1]);
  }

  // With everyone listed and heard, the last voice left takes the last name.
  if (complete && S === P) {
    for (let changed = true; changed; ) {
      changed = false;
      const freeS = speakers.map((_, s) => s).filter((s) => !given.has(s));
      const freeP = people.map((_, p) => p).filter((p) => !taken.has(p));
      if (!freeS.length) break;
      const open = (s: number, p: number) => score[s]![p]! > -NOT_SELF;
      for (const s of freeS) {
        const options = freeP.filter((p) => open(s, p));
        if (options.length !== 1) continue;
        const p = options[0]!;
        if (score[s]![p]! < 0) continue;
        // Another free voice with a real claim on that name keeps it open.
        if (freeS.some((k) => k !== s && open(k, p) && (freeP.length === 1 || score[k]![p]! > score[s]![p]!))) continue;
        if (freeS.some((k) => k !== s && open(k, p) && freeP.filter((q) => open(k, q)).length === 1)) continue;
        given.set(s, p);
        taken.add(p);
        changed = true;
        break;
      }
    }
  }

  const out: Record<string, string> = {};
  for (const [s, p] of given) out[speakers[s]!] = people[p]!;
  return out;
}

function nameTurns(result: DiarizationResult): NameTurn[] {
  // Pauses inside one person's speech do not make a new turn here.
  const out: NameTurn[] = [];
  for (const t of resultToTurns(result)) {
    const last = out[out.length - 1];
    if (last && last.speaker === t.speakerId) {
      last.text = `${last.text} ${t.text}`;
      last.end = Math.max(last.end, t.end);
    } else out.push({ speaker: t.speakerId, text: t.text, start: t.start, end: t.end });
  }
  return out;
}

/** Voices in the order they first take the floor, ignoring a stray word at the very start. */
function speakingOrder(turns: NameTurn[], speakers: string[]): string[] {
  const order: string[] = [];
  for (const t of turns) if (!order.includes(t.speaker) && wordCount(t) > NOD_WORDS) order.push(t.speaker);
  for (const s of speakers) if (!order.includes(s)) order.push(s);
  return order;
}

function applyNames(result: DiarizationResult, names: Record<string, string>, people: string[]): DiarizationResult {
  return { ...withSpeakerLabels(result, names), people };
}

/** Name the voices of a finished diarization. */
export function nameSpeakers(result: DiarizationResult, opts: { people: string[]; count?: number; inOrder?: boolean }): DiarizationResult {
  const { people } = opts;
  if (!people.length) return result;
  const speakers = result.speakers.map((s) => s.id);
  const turns = nameTurns(result);
  if (opts.inOrder) {
    const names: Record<string, string> = {};
    speakingOrder(turns, speakers).forEach((s, i) => {
      if (people[i]) names[s] = people[i]!;
    });
    return applyNames(result, names, people);
  }
  return applyNames(result, assignNames(nameEvidence(turns, speakers, people), opts.count === people.length), people);
}
