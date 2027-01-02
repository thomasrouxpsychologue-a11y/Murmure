"use client";

import { useEffect, useMemo, useState } from "react";
import { CutSession } from "../lib/cut-client";
import { formatTime } from "../lib/cut-plan";
import {
  detectPartStarts,
  humanSpeakerNames,
  interlocuteurWord,
  partCutRefusal,
  partsFromStarts,
  resultForParts,
  startsForPartCount,
  startsFromEndMarker,
  startsFromMarkers,
  type DiarizationPart,
} from "../lib/diarization-parts";
import type { DiarizationResult } from "../lib/diarization-types";
import { resultToTurns } from "../lib/diarization-build";
import { bindSourceFile, loadSourceFile } from "../lib/source-audio";
import { PLAUD_FILE_ACCEPT } from "../lib/plaud-audio";

export type PartResume = {
  file: File;
  speakerCount: number;
  people: string[];
};

type Ready = { file: File; url: string; startMs: number; endMs: number };

type Props = {
  historyId: string | null;
  result: DiarizationResult;
  busy: boolean;
  onResume: (resume: PartResume) => void;
};

function clock(ms: number): string {
  return formatTime(ms, false);
}

/** Cut the recording on the diarization parts, then resume each piece with its exact speaker count. */
export function SessionAudioParts({ historyId, result, busy, onResume }: Props) {
  const partResult = useMemo(() => resultForParts(result), [result]);
  const auto = useMemo(
    () => detectPartStarts(partResult.segments, partResult.speakers),
    [partResult],
  );
  const [starts, setStarts] = useState<number[]>(auto);
  const [manual, setManual] = useState(false);
  const [selected, setSelected] = useState(0);
  const [markerStart, setMarkerStart] = useState<number | null>(null);
  const [markerEnd, setMarkerEnd] = useState<number | null>(null);
  const [source, setSource] = useState<File | null>(null);
  const [needFile, setNeedFile] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [ready, setReady] = useState<Ready[]>([]);
  const [cutAt, setCutAt] = useState("");
  const [partCount, setPartCount] = useState("2");
  const [movingFrom, setMovingFrom] = useState<number | null>(null);
  const [moveTo, setMoveTo] = useState("");

  useEffect(() => {
    setStarts(auto);
    setManual(false);
    setSelected(0);
    setMarkerStart(null);
    setMarkerEnd(null);
    setMovingFrom(null);
    setMoveTo("");
    setReady((prev) => {
      for (const item of prev) URL.revokeObjectURL(item.url);
      return [];
    });
    setStatus(null);
    setError(null);
  }, [auto, result.createdAt]);

  useEffect(() => {
    let stop = false;
    setSource(null);
    setNeedFile(false);
    if (!historyId) return;
    void loadSourceFile(historyId).then((file) => {
      if (stop) return;
      setSource(file);
      setNeedFile(!file);
    });
    return () => {
      stop = true;
    };
  }, [historyId]);

  const parts = partsFromStarts(partResult, starts);
  const turns = resultToTurns(partResult);

  function applyStarts(next: number[]) {
    setStarts([...new Set(next)].sort((a, b) => a - b));
    setManual(true);
    setReady((prev) => {
      for (const item of prev) URL.revokeObjectURL(item.url);
      return [];
    });
  }

  function applyMarkerSpan(start: number, end: number) {
    const found = startsFromMarkers(partResult, start, end, starts);
    if (!found.ok) {
      setError(found.error);
      return;
    }
    setError(null);
    applyStarts(found.starts);
    setSelected(0);
  }

  function applyEndMarker(end: number) {
    const found = startsFromEndMarker(partResult, end, starts);
    if (!found.ok) {
      setError(found.error);
      return;
    }
    setError(null);
    applyStarts(found.starts);
    setSelected(0);
  }

  /** An end after the previous end closes the current selection. The old start must not stay attached. */
  function placeEndMarker(index: number) {
    setError(null);
    if (markerEnd != null && index > markerEnd) {
      setMarkerStart(null);
      setMarkerEnd(index);
      applyEndMarker(index);
      return;
    }
    setMarkerEnd(index);
    if (markerStart != null) applyMarkerSpan(markerStart, index);
    else applyEndMarker(index);
  }

  /** A start after the previous end opens the next part. The old end must not stay attached. */
  function placeStartMarker(index: number) {
    setError(null);
    if (markerEnd != null && index > markerEnd) {
      setMarkerStart(index);
      setMarkerEnd(null);
      return;
    }
    setMarkerStart(index);
    if (markerEnd != null) applyMarkerSpan(index, markerEnd);
  }

  async function onPick(file: File | undefined) {
    if (!file || !historyId) return;
    await bindSourceFile(historyId, file);
    setSource(file);
    setNeedFile(false);
    setError(null);
  }

  async function recut() {
    if (!source || parts.length < 1) return;
    setWorking(true);
    setError(null);
    setStatus("Envoi de l’enregistrement pour le redécouper…");
    let session: CutSession | null = null;
    try {
      const opened = await CutSession.open(source, source.name, (message) => setStatus(message));
      session = opened.session;
      const next: Ready[] = [];
      for (const part of parts) {
        setStatus(`Découpe de la partie ${part.index + 1}/${parts.length}…`);
        const out = await session.cut(part.startMs, part.endMs, "import", (message) => setStatus(`Partie ${part.index + 1} · ${message}`));
        const name = `${source.name.replace(/\.[^.]+$/, "")} – partie ${part.index + 1}.${out.ext}`;
        const file = new File([out.blob], name, { type: out.mime });
        next.push({ file, url: URL.createObjectURL(file), startMs: part.startMs, endMs: part.endMs });
      }
      setReady((prev) => {
        for (const item of prev) URL.revokeObjectURL(item.url);
        return next;
      });
      setStatus(parts.length > 1 ? `${parts.length} fichiers audio prêts, un par partie.` : "Fichier audio prêt.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Redécoupe impossible.");
      setStatus(null);
    } finally {
      session?.close();
      setWorking(false);
    }
  }

  const locked = busy || working;

  return (
    <section className="session-parts" aria-label="Parties de la diarisation" data-testid="session-parts">
      <p className="result-kicker">Après la diarisation</p>
      <h3>Reprendre les parties</h3>
      <p className="session-parts-lede">
        {parts.length > 1
          ? `${parts.length} parties. Les coupes suivent les mots de début comme bonjour, les mots de fin comme au revoir ou à bientôt, et un changement de noms ou de prénoms. Les onglets en haut ouvrent chaque partie. Redécoupez l’audio selon ces coupes, puis reprenez chaque fichier avec le nombre exact d’interlocuteurs de cette partie.`
          : "Une seule partie. Les mots de début et de fin, et les noms, n’ont pas séparé plusieurs séances. Posez un marqueur de fin, ou un marqueur de début et un marqueur de fin, ou coupez avant un tour, puis redécoupez l’audio."}
      </p>

      {parts.length > 1 || manual ? (
        <>
          <div
            className="session-part-tabs"
            role="tablist"
            aria-label="Parties de la diarisation"
            data-testid="session-part-tabs"
          >
            {parts.map((part) => {
              const names = humanSpeakerNames(part.speakerLabels);
              const active = part.index === Math.min(selected, parts.length - 1);
              return (
                <button
                  key={`tab-${part.startMs}-${part.endMs}`}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={active ? "session-part-tab is-active" : "session-part-tab"}
                  data-testid={`session-part-tab-${part.index}`}
                  disabled={locked}
                  onClick={() => setSelected(part.index)}
                >
                  <strong>Partie {part.index + 1}</strong>
                  <span>
                    {names.length ? names.join(", ") : part.speakerLabels.join(", ")}
                  </span>
                </button>
              );
            })}
          </div>
          <ol className="session-part-list">
            {parts
              .filter((part) => part.index === Math.min(selected, parts.length - 1))
              .map((part) => (
                <PartCard
                  key={`${part.startMs}-${part.endMs}`}
                  part={part}
                  fullText={partResult.segments
                    .slice(part.fromSegment, parts[part.index + 1]?.fromSegment ?? partResult.segments.length)
                    .map((seg) => {
                      const speaker = partResult.speakers.find((s) => s.id === seg.speakerId)?.label ?? "Locuteur";
                      return `${speaker} — ${seg.text.trim()}`;
                    })
                    .filter(Boolean)
                    .join("\n\n")}
                  ready={ready[part.index] ?? null}
                  locked={locked}
                  onResume={onResume}
                  onDrop={part.index === 0 ? undefined : () => applyStarts(starts.filter((s) => s !== part.fromSegment))}
                  onMove={
                    part.index === 0
                      ? undefined
                      : () => {
                          setMovingFrom(part.fromSegment);
                          setMoveTo("");
                          setError(null);
                        }
                  }
                />
              ))}
          </ol>
        </>
      ) : (
        <p className="session-parts-one" data-testid="session-one-part">
          {parts[0] ? `${parts[0].speakerCount} ${interlocuteurWord(parts[0].speakerCount)} dans cette diarisation.` : "Aucun tour à découper."}
        </p>
      )}

      <div className="session-cut-markers" data-testid="session-cut-markers">
        <p className="session-parts-lede">
          Posez un marqueur de fin : la partie en cours s’arrête là, même sans marqueur de début, et le texte suivant commence la partie suivante. Un marqueur de début et un marqueur de fin délimitent encore le passage entre les deux.
        </p>
        <p className="status-line" role="status" data-testid="session-marker-status">
          {markerStart == null && markerEnd == null
            ? "Aucun marqueur posé."
            : `Début : ${markerStart == null ? "pas encore" : "posé"} · Fin : ${markerEnd == null ? "pas encore" : "posée"}`}
        </p>
        <ol className="session-marker-text" data-testid="session-marker-text">
          {partResult.segments.map((seg, index) => {
            const speaker = partResult.speakers.find((s) => s.id === seg.speakerId)?.label ?? "Locuteur";
            const isStart = markerStart === index;
            const isEnd = markerEnd === index;
            const inside =
              markerStart != null && markerEnd != null && index >= markerStart && index <= markerEnd;
            return (
              <li
                key={`marker-${seg.id}-${index}`}
                className={isStart || isEnd ? "is-marker" : inside ? "is-inside" : undefined}
              >
                <p>
                  {isStart ? <span className="session-marker-flag">Début · </span> : null}
                  {isEnd ? <span className="session-marker-flag">Fin · </span> : null}
                  {clock(Math.round(seg.start * 1000))} · {speaker} — {seg.text}
                </p>
                <span className="session-part-actions">
                  <button
                    type="button"
                    className={isStart ? "solid-btn" : "ghost-btn"}
                    data-testid={`session-marker-start-${index}`}
                    disabled={locked}
                    onClick={() => placeStartMarker(index)}
                  >
                    {isStart ? "Début posé" : "Marqueur de début"}
                  </button>
                  <button
                    type="button"
                    className={isEnd ? "solid-btn" : "ghost-btn"}
                    data-testid={`session-marker-end-${index}`}
                    disabled={locked}
                    onClick={() => placeEndMarker(index)}
                  >
                    {isEnd ? "Fin posée" : "Marqueur de fin"}
                  </button>
                </span>
              </li>
            );
          })}
        </ol>
        <button
          type="button"
          className="solid-btn"
          data-testid="session-marker-apply"
          disabled={locked || markerEnd == null}
          onClick={() => {
            if (markerEnd == null) return;
            if (markerStart != null) applyMarkerSpan(markerStart, markerEnd);
            else applyEndMarker(markerEnd);
          }}
        >
          Délimiter cette partie
        </button>
      </div>

      <div className="session-cut-row">
        <label htmlFor="session-part-count">Nombre de parties</label>
        <input
          id="session-part-count"
          className="session-cut-select"
          data-testid="session-part-count"
          inputMode="numeric"
          autoComplete="off"
          value={partCount}
          disabled={locked}
          onChange={(e) => setPartCount(e.target.value)}
        />
        <button
          type="button"
          className="solid-btn"
          data-testid="session-part-count-go"
          disabled={locked || partResult.segments.length < 2}
          onClick={() => {
            const found = startsForPartCount(partResult, partCount);
            if (!found.ok) {
              setError(found.error);
              return;
            }
            setError(null);
            applyStarts(found.starts);
          }}
        >
          Découper en ce nombre de parties
        </button>
      </div>

      <div className="session-cut-row">
        <label htmlFor="session-cut-at">Couper avant le tour</label>
        <select
          id="session-cut-at"
          className="session-cut-select"
          value={cutAt}
          disabled={locked || turns.length < 2}
          onChange={(e) => setCutAt(e.target.value)}
        >
          <option value="">Choisir un tour</option>
          {partResult.segments.slice(1).map((seg, i) => {
            const turn = turns.find((t) => Math.abs(t.start - seg.start) < 0.05 && t.speakerId === seg.speakerId);
            const speaker = turn?.speaker ?? partResult.speakers.find((s) => s.id === seg.speakerId)?.label ?? "Locuteur";
            return (
              <option key={`${seg.id}-${i}`} value={String(i + 1)}>
                {clock(Math.round(seg.start * 1000))} · {speaker} · {seg.text.slice(0, 42)}
              </option>
            );
          })}
        </select>
        <button
          type="button"
          className="ghost-btn"
          disabled={locked || !cutAt}
          onClick={() => {
            const index = Number(cutAt);
            const why = partCutRefusal(partResult, starts, index);
            if (why) {
              setError(why);
              return;
            }
            setError(null);
            applyStarts([...starts, index]);
            setCutAt("");
          }}
        >
          Ajouter la coupe
        </button>
        {manual ? (
          <button type="button" className="ghost-btn" disabled={locked} onClick={() => { setStarts(auto); setManual(false); setReady([]); setMovingFrom(null); }}>
            Rétablir les coupes de la diarisation
          </button>
        ) : null}
      </div>

      {movingFrom != null ? (
        <div className="session-cut-row">
          <label htmlFor="session-move-cut">Déplacer la coupe</label>
          <select
            id="session-move-cut"
            className="session-cut-select"
            data-testid="session-move-cut"
            value={moveTo}
            disabled={locked}
            onChange={(e) => setMoveTo(e.target.value)}
          >
            <option value="">Choisir le nouvel endroit</option>
            {partResult.segments.slice(1).map((seg, i) => {
              const index = i + 1;
              if (index === movingFrom) return null;
              const speaker = partResult.speakers.find((s) => s.id === seg.speakerId)?.label ?? "Locuteur";
              return (
                <option key={`move-${seg.id}`} value={String(index)}>
                  {clock(Math.round(seg.start * 1000))} · {speaker} · {seg.text.slice(0, 42)}
                </option>
              );
            })}
          </select>
          <button
            type="button"
            className="solid-btn"
            data-testid="session-move-cut-go"
            disabled={locked || !moveTo}
            onClick={() => {
              const index = Number(moveTo);
              const without = starts.filter((s) => s !== movingFrom);
              const why = partCutRefusal(partResult, without, index);
              if (why) {
                setError(why);
                return;
              }
              setError(null);
              applyStarts([...without, index]);
              setMovingFrom(null);
              setMoveTo("");
            }}
          >
            Déplacer ici
          </button>
          <button type="button" className="ghost-btn" disabled={locked} onClick={() => { setMovingFrom(null); setMoveTo(""); }}>
            Annuler
          </button>
        </div>
      ) : null}

      {needFile ? (
        <label className="ghost-btn session-file">
          Choisir l’enregistrement d’origine
          <input
            type="file"
            accept={PLAUD_FILE_ACCEPT}
            disabled={locked}
            onChange={(e) => void onPick(e.target.files?.[0])}
          />
        </label>
      ) : null}

      <div className="cta-row">
        <button
          type="button"
          className="solid-btn"
          data-testid="recut-audio"
          disabled={locked || !source || parts.length < 1}
          onClick={() => void recut()}
        >
          {working ? "Redécoupe…" : parts.length > 1 ? "Redécouper l’audio selon ces parties" : "Préparer l’audio de cette partie"}
        </button>
      </div>
      {status ? <p className="status-line" role="status">{status}</p> : null}
      {error ? <p className="status-line status-warn" role="alert">{error}</p> : null}
    </section>
  );
}

function PartCard({
  part,
  fullText,
  ready,
  locked,
  onResume,
  onDrop,
  onMove,
}: {
  part: DiarizationPart;
  fullText: string;
  ready: Ready | null;
  locked: boolean;
  onResume: (resume: PartResume) => void;
  onDrop?: () => void;
  onMove?: () => void;
}) {
  const names = humanSpeakerNames(part.speakerLabels);
  const count = part.speakerCount;
  return (
    <li className="session-part" data-testid="session-part" data-speakers={count} data-start={part.startMs} data-end={part.endMs}>
      <div className="session-part-head">
        <strong>Partie {part.index + 1}</strong>
        <span>{clock(part.startMs)} → {clock(part.endMs)}</span>
      </div>
      <p className="session-part-count" data-testid="part-speaker-count">
        {count} {interlocuteurWord(count)}
        {names.length ? ` · ${names.join(", ")}` : part.speakerLabels.length ? ` · ${part.speakerLabels.join(", ")}` : ""}
      </p>
      {fullText ? (
        <pre className="session-part-preview" data-testid="session-part-full-text">
          {fullText}
        </pre>
      ) : null}
      <div className="session-part-actions">
        {ready ? (
          <a className="ghost-btn" href={ready.url} download={ready.file.name} data-testid="part-audio">
            Télécharger l’audio
          </a>
        ) : null}
        <button
          type="button"
          className="solid-btn"
          data-testid="resume-part"
          disabled={locked || !ready}
          onClick={() => ready && onResume({ file: ready.file, speakerCount: count, people: names })}
        >
          Reprendre avec {count} {interlocuteurWord(count)}
        </button>
        {onMove ? (
          <button type="button" className="ghost-btn" data-testid="move-part-cut" disabled={locked} onClick={onMove}>
            Déplacer la coupe
          </button>
        ) : null}
        {onDrop ? (
          <button type="button" className="ghost-btn" disabled={locked} onClick={onDrop}>
            Retirer la coupe
          </button>
        ) : null}
      </div>
    </li>
  );
}
