"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { effectiveSpeakerCount, MAX_SPEAKER_COUNT, parsePeople, parseSpeakerCount } from "../lib/import-options";
import { forgetPeople, loadPeople, savePeople, type PeopleChoice } from "../lib/people-memory";

export type CountProposal = {
  state: "running" | "ready" | "failed" | "stopped";
  count: number | null;
};

type Props = {
  file: { name: string; size: string };
  disabled?: boolean;
  /** Further optional fields shown above the actions. */
  extra?: ReactNode;
  /** Move focus to the name field; off on touch screens, where it opens the keyboard. */
  autoFocus?: boolean;
  /** Voice count proposed from the recording, before diarization. */
  proposal?: CountProposal | null;
  /** Exact count of a part being resumed. The proposal does not replace it. */
  initialCount?: number;
  initialPeople?: string[];
  /** Hide “Passer” so the resumed part keeps its count unless the user changes it. */
  lockCount?: boolean;
  onStart: (choice: PeopleChoice) => void;
  onSkip: () => void;
  onCancel: () => void;
};

function describe(c: PeopleChoice): string {
  const n = c.count ?? c.people.length;
  const count = `${n} personne${n > 1 ? "s" : ""}`;
  return c.people.length ? `${c.people.join(", ")}${n > c.people.length ? ` (${count})` : ""}` : count;
}

function peopleWord(n: number): string {
  return n > 1 ? "personnes" : "personne";
}

/** Optional step between choosing a file and starting the diarization. */
export function PeopleStep({ file, disabled, extra, autoFocus, proposal, initialCount, initialPeople, lockCount, onStart, onSkip, onCancel }: Props) {
  const [people, setPeople] = useState<string[]>(initialPeople ?? []);
  const [draft, setDraft] = useState("");
  const [count, setCount] = useState<number | undefined>(initialCount);
  const [touched, setTouched] = useState(Boolean(initialCount));
  const [inOrder, setInOrder] = useState(false);
  const [last, setLast] = useState<PeopleChoice | null>(null);
  const rootRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    setLast(loadPeople());
    (autoFocus ? inputRef.current : titleRef.current)?.focus({ preventScroll: true });
    rootRef.current?.scrollIntoView({ block: "nearest" });
  }, [autoFocus]);

  // Prefill the proposed count until the user changes it.
  useEffect(() => {
    if (touched || proposal?.state !== "ready" || !proposal.count) return;
    setCount(proposal.count);
  }, [proposal, touched]);

  // A name still in the field counts, even without pressing "Ajouter".
  const listed = parsePeople([...people, ...parsePeople(draft)]);
  const chosen = count ? Math.max(count, listed.length) : undefined;
  const effective = effectiveSpeakerCount(chosen, listed);
  const full = people.length >= MAX_SPEAKER_COUNT;
  const waiting = proposal?.state === "running";
  const mustValidate = proposal != null;
  const locked = Boolean(chosen ?? effective ?? (mustValidate ? proposal?.count : undefined));

  const commit = (text = draft) => {
    setPeople(parsePeople([...people, ...parsePeople(text)]));
    setDraft("");
  };

  const onType = (text: string) => {
    const cut = Math.max(text.lastIndexOf(","), text.lastIndexOf(";"));
    if (cut < 0) return setDraft(text);
    setPeople(parsePeople([...people, ...parsePeople(text.slice(0, cut))]));
    setDraft(text.slice(cut + 1).trimStart());
  };

  const start = () => {
    const n = chosen ?? effective ?? (mustValidate ? proposal?.count ?? undefined : undefined);
    if (mustValidate && !n) return;
    const choice: PeopleChoice = { people: listed, count: n, inOrder: inOrder && listed.length > 0 };
    savePeople(choice);
    onStart(choice);
  };

  const proposalLine =
    proposal?.state === "running"
      ? "Repérage du nombre de personnes dans l’enregistrement…"
      : proposal?.state === "ready" && proposal.count
        ? `Proposition : ${proposal.count} ${peopleWord(proposal.count)}. Vous pouvez changer ce nombre avant de valider.`
        : proposal?.state === "failed"
          ? "Le nombre de personnes n’a pas pu être proposé. Choisissez-le avant de valider."
          : proposal?.state === "stopped"
            ? "Repérage arrêté. Choisissez le nombre de personnes, ou relancez plus tard."
            : null;

  const hint = waiting
    ? "Le nombre proposé apparaîtra ici. Vous pourrez le changer avant de valider."
    : listed.length === 1 && !chosen
      ? "Un seul nom ne fixe pas le nombre de personnes. Choisissez 1 si cette personne parle seule."
      : listed.length > 1 && !chosen
        ? `La diarisation cherchera ${effective} voix, une par nom.`
        : chosen
          ? lockCount
            ? `Cette partie compte ${effective} ${peopleWord(effective ?? 1)}. La diarisation reprendra avec ce nombre exact.`
            : `Après validation, la diarisation retiendra ${effective} voix.`
          : "Indiquez les noms, le nombre de personnes, ou les deux.";

  return (
    <section ref={rootRef} className="people-step" aria-labelledby="people-step-title">
      <div className="people-head">
        <p className="result-kicker">Avant la diarisation</p>
        <h2 id="people-step-title" ref={titleRef} tabIndex={-1}>
          {lockCount ? "Reprise de la partie" : "Personnes présentes"}
        </h2>
        <p className="people-file">
          {file.name} · {file.size}
        </p>
      </div>

      {proposalLine ? (
        <p className="people-proposal" id="speaker-proposal" role="status">
          {proposalLine}
        </p>
      ) : null}

      {last && !listed.length && !count ? (
        <div className="people-reuse">
          <button
            type="button"
            className="ghost-btn people-reuse-btn"
            onClick={() => {
              setPeople(last.people);
              setCount(last.count);
              setTouched(true);
              setInOrder(Boolean(last.inOrder));
            }}
          >
            Reprendre la dernière liste : {describe(last)}
          </button>
          <button
            type="button"
            className="people-link"
            onClick={() => {
              forgetPeople();
              setLast(null);
            }}
          >
            Oublier
          </button>
        </div>
      ) : null}

      <div className="people-fields">
        <div className="import-option import-option-wide">
          <label htmlFor="people-name">Noms ou prénoms</label>
          <div className="people-add">
            <input
              ref={inputRef}
              id="people-name"
              type="text"
              value={draft}
              disabled={full}
              maxLength={1000}
              placeholder={full ? `${MAX_SPEAKER_COUNT} noms au maximum` : "Ex. Camille"}
              autoComplete="off"
              autoCapitalize="words"
              spellCheck={false}
              enterKeyHint="next"
              onChange={(e) => onType(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (draft.trim()) commit();
                  else e.currentTarget.blur();
                }
              }}
            />
            <button
              type="button"
              className="ghost-btn"
              disabled={full || !parsePeople(draft).length}
              onClick={() => {
                commit();
                inputRef.current?.focus();
              }}
            >
              Ajouter
            </button>
          </div>
        </div>
        <label className="import-option">
          <span>Nombre de personnes</span>
          <select
            id="speaker-count"
            value={chosen ? String(chosen) : ""}
            onChange={(e) => {
              setTouched(true);
              setCount(parseSpeakerCount(e.target.value));
            }}
          >
            <option value="">{listed.length > 1 ? `Selon les noms (${listed.length})` : waiting ? "Repérage…" : "À valider"}</option>
            {Array.from({ length: MAX_SPEAKER_COUNT }, (_, i) => i + 1)
              .filter((n) => n >= listed.length)
              .map((n) => (
                <option key={n} value={String(n)}>
                  {n}
                </option>
              ))}
          </select>
        </label>
      </div>

      {people.length ? (
        <ol className="people-list" aria-label="Personnes ajoutées">
          {people.map((name, i) => (
            <li key={name} className="people-chip">
              {inOrder ? <span className="people-rank">{i + 1}.</span> : null}
              <span className="people-chip-name">{name}</span>
              <button type="button" aria-label={`Retirer ${name}`} onClick={() => setPeople(people.filter((p) => p !== name))}>
                ×
              </button>
            </li>
          ))}
        </ol>
      ) : null}

      <p className="people-hint" aria-live="polite">
        {hint}
      </p>

      {listed.length ? (
        <div className="people-order">
          <label className="engine-option">
            <input id="people-in-order" type="checkbox" checked={inOrder} onChange={(e) => setInOrder(e.target.checked)} />
            Noms donnés dans l’ordre de prise de parole
          </label>
          <p className="people-hint">
            {inOrder
              ? "La première voix entendue reçoit le premier nom, et ainsi de suite."
              : effective === 1
                ? "La voix entendue recevra ce nom."
                : "Un nom est attribué quand il est prononcé dans l’enregistrement. Les autres voix restent « Locuteur » et vous pourrez les nommer ensuite."}
          </p>
        </div>
      ) : null}

      {extra}

      <div className="cta-row people-actions">
        <button type="button" id="people-start" className="solid-btn" disabled={disabled || waiting || (mustValidate && !locked)} onClick={start}>
          {mustValidate ? "Valider et lancer la diarisation" : "Lancer la diarisation"}
        </button>
        {lockCount ? null : (
          <button type="button" id="people-skip" className="ghost-btn" disabled={disabled} onClick={onSkip}>
            Passer cette étape
          </button>
        )}
        <button type="button" className="people-link" onClick={onCancel}>
          Annuler
        </button>
      </div>
    </section>
  );
}
