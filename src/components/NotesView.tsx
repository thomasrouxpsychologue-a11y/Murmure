"use client";

import { useState, type CSSProperties, type ReactNode } from "react";
import {
  shownSpeakers,
  speakerSharePercent,
  type FormattedNotes,
  type NotesBlock,
  type NotesContent,
} from "../lib/notes-format";
import { speakerColor } from "./SpeakerEditor";

/** Bold and italics from Markdown; anything else stays as written. */
export function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re =
    /\*\*([^*\s](?:[^*]*[^*\s])?)\*\*|(^|[^\p{L}\p{N}*])\*([^*\s](?:[^*]*[^*\s])?)\*(?![\p{L}\p{N}*])|(^|[^\p{L}\p{N}_])_([^_\s](?:[^_]*[^_\s])?)_(?![\p{L}\p{N}_])/gu;
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const lead = m[2] ?? m[4] ?? "";
    const start = m.index + lead.length;
    if (start > last) out.push(text.slice(last, start));
    if (m[1]) out.push(<strong key={key++}>{m[1]}</strong>);
    else out.push(<em key={key++}>{m[3] ?? m[5]}</em>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function plural(n: number, one: string, many = `${one}s`) {
  return `${n.toLocaleString("fr-FR")} ${n > 1 ? many : one}`;
}

function initials(label: string): string {
  const num = label.match(/(\d{1,3})$/);
  if (num) return String(Number(num[1]));
  const words = label
    .replace(/^(?:dr|pr|m|mme|mlle|me)\.?\s+/i, "")
    .split(/[\s_-]+/)
    .filter((w) => /\p{L}/u.test(w));
  if (!words.length) return "?";
  const pick = words.length > 1 ? [words[0]!, words[words.length - 1]!] : [words[0]!];
  return pick.map((w) => w.match(/\p{L}/u)![0]).join("").toUpperCase();
}

function tint(color: number): CSSProperties {
  return { "--speaker": speakerColor(color) } as CSSProperties;
}

function Content({ content }: { content: NotesContent[] }) {
  return (
    <>
      {content.map((c, i) => {
        if (c.kind === "list") {
          const items = c.items.map((it, j) => <li key={j}>{renderInline(it)}</li>);
          return c.ordered ? (
            <ol key={i} className="notes-list" start={c.start}>
              {items}
            </ol>
          ) : (
            <ul key={i} className="notes-list">
              {items}
            </ul>
          );
        }
        if (c.kind === "quote") {
          return (
            <blockquote key={i} className="notes-quote">
              {renderInline(c.text)}
            </blockquote>
          );
        }
        return (
          <p key={i} className="notes-p">
            {renderInline(c.text)}
          </p>
        );
      })}
    </>
  );
}

type Props = {
  notes: FormattedNotes;
  /** Title shown when the text has none of its own. */
  fallbackTitle?: string;
  kicker?: string;
  /** Controls shown beside the title. */
  actions?: ReactNode;
  /** Replaces the reading area, e.g. with the editor. */
  children?: ReactNode;
};

export function NotesView({ notes, fallbackTitle, kicker, actions, children }: Props) {
  const title = notes.title || fallbackTitle?.trim() || null;
  const speakers = shownSpeakers(notes);
  const spoken = speakers.reduce((s, x) => s + x.words, 0);
  const stats = [
    speakers.length ? plural(speakers.length, "locuteur") : null,
    notes.turns ? plural(notes.turns, "tour de parole", "tours de parole") : null,
    plural(notes.words, "mot"),
  ].filter(Boolean);

  const first = notes.blocks[0];
  const blocks: NotesBlock[] =
    first && first.kind !== "heading"
      ? [{ kind: "heading", text: notes.turns ? "Échanges" : "Texte" }, ...notes.blocks]
      : notes.blocks;

  return (
    <article className="notes" aria-label="Notes mises en forme">
      <header className="notes-head">
        <div className="notes-head-text">
          <p className="notes-kicker">
            {kicker ?? (notes.turns ? "Narration diarisée" : "Texte intégral")}
          </p>
          {title ? <h2 className="notes-title">{title}</h2> : null}
          {notes.meta.map((m, i) => (
            <p key={i} className="notes-meta">
              {m}
            </p>
          ))}
          <p className="notes-meta">{stats.join(" · ")}</p>
        </div>
        {actions ? <div className="notes-actions">{actions}</div> : null}
      </header>

      {children ?? (
        <>
          {speakers.length ? (
            <ul className="notes-speakers" aria-label="Locuteurs">
              {speakers.map((s, i) => (
                <li key={`${s.label}-${i}`} className="notes-chip" style={tint(s.color)}>
                  <span className="notes-avatar" aria-hidden>
                    {initials(s.label)}
                  </span>
                  <span className="notes-chip-name">{s.label}</span>
                  {spoken && speakers.length > 1 ? (
                    <span className="notes-chip-share" title="Part des mots prononcés">
                      {speakerSharePercent(s.words, spoken)} %
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}

          <div className="notes-body">
            {blocks.length === 0 ? <p className="notes-empty">Aucun texte à afficher.</p> : null}
            {blocks.map((b, i) => {
              if (b.kind === "heading") {
                return (
                  <h3 key={i} className="notes-section">
                    {b.text}
                  </h3>
                );
              }
              if (b.kind === "divider") return <hr key={i} className="notes-divider" />;
              if (b.kind === "prose") {
                return (
                  <div key={i} className="notes-prose">
                    <Content content={b.content} />
                  </div>
                );
              }
              const s = notes.speakers[b.speaker]!;
              return (
                <div key={i} className="notes-turn" style={tint(s.color)}>
                  <div className="notes-who">
                    <span className="notes-avatar" aria-hidden>
                      {initials(s.label)}
                    </span>
                    <h4 className="notes-name">{s.label}</h4>
                    {b.time ? <span className="notes-time">{b.time}</span> : null}
                    {b.overlap ? <span className="badge badge-overlap">chevauchement</span> : null}
                  </div>
                  <div className="notes-said">
                    <Content content={b.content} />
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </article>
  );
}

/** Reading view with a switch to the full editor. */
export function EditableNotes({
  notes,
  fallbackTitle,
  kicker,
  value,
  onChange,
  editorLabel,
  extraActions,
  editable = true,
}: {
  notes: FormattedNotes;
  fallbackTitle?: string;
  kicker?: string;
  value: string;
  onChange: (value: string) => void;
  editorLabel: string;
  extraActions?: ReactNode;
  editable?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const open = editable && editing;
  return (
    <NotesView
      notes={notes}
      fallbackTitle={fallbackTitle}
      kicker={kicker}
      actions={
        editable || extraActions ? (
          <>
            {editable ? (
              <button
                type="button"
                className="ghost-btn"
                aria-pressed={open}
                onClick={() => setEditing((v) => !v)}
              >
                {open ? "Revenir à la lecture" : "Modifier le texte"}
              </button>
            ) : null}
            {open ? null : extraActions}
          </>
        ) : null
      }
    >
      {open ? (
        <label className="field">
          <span>{editorLabel}</span>
          <textarea
            className="raw-full-editor notes-editor"
            rows={18}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
        </label>
      ) : undefined}
    </NotesView>
  );
}
