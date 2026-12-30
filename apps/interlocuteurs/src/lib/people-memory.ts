/** The last list of people used for an import, kept on this device for reuse. */

import { parsePeople, parseSpeakerCount } from "./import-options";

const KEY = "interlocuteurs.people.v1";

export type PeopleChoice = { people: string[]; count?: number; inOrder?: boolean };

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function store(): Store | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function loadPeople(s: Store | null = store()): PeopleChoice | null {
  try {
    const raw = JSON.parse(s?.getItem(KEY) ?? "null") as { people?: unknown; count?: unknown; inOrder?: unknown } | null;
    if (!raw || typeof raw !== "object") return null;
    const people = Array.isArray(raw.people) ? parsePeople(raw.people) : [];
    const count = typeof raw.count === "number" ? parseSpeakerCount(raw.count) : undefined;
    if (!people.length && !count) return null;
    return { people, count, inOrder: raw.inOrder === true };
  } catch {
    return null;
  }
}

export function savePeople(choice: PeopleChoice, s: Store | null = store()): void {
  if (!choice.people.length && !choice.count) return;
  try {
    s?.setItem(KEY, JSON.stringify(choice));
  } catch {
    /* storage full or blocked */
  }
}

export function forgetPeople(s: Store | null = store()): void {
  try {
    s?.removeItem(KEY);
  } catch {
    /* storage blocked */
  }
}
