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
  startsForPartCount,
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
  const auto = useMemo(() => detectPartStarts(result.segments), [result]);
  const [starts, setStarts] = useState<number[]>(auto);
  const [manual, setManual] = useState(false);
  const [source, setSource] = useState<File | null>(null);
  const [needFile, setNeedFile] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [ready, setReady] = useState<Ready[]>([]);
  const [cutAt, setCutAt] = useState("");
  const [partCount, setPartCount] = useState("2");

  useEffect(() => {
    setStarts(auto);
    setManual(false);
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

  const parts = partsFromStarts(result, starts);
  const turns = resultToTurns(result);

  function applyStarts(next: number[]) {
    setStarts([...new Set(next)].sort((a, b) => a - b));
    setManual(true);
    setReady((prev) => {
      for (const item of prev) URL.revokeObjectURL(item.url);
      return [];
    });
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
          ? `${parts.length} parties. Redécoupez l’audio selon ces coupes, puis reprenez chaque fichier avec le nombre exact d’interlocuteurs de cette partie.`
          : "Une seule partie. Coupez avant un tour si l’enregistrement contient plusieurs séances, puis redécoupez l’audio."}
      </p>

      {parts.length > 1 || manual ? (
        <ol className="session-part-list">
          {parts.map((part) => (
            <PartCard
              key={`${part.startMs}-${part.endMs}`}
              part={part}
              ready={ready[part.index] ?? null}
              locked={locked}
              onResume={onResume}
              onDrop={part.index === 0 ? undefined : () => applyStarts(starts.filter((s) => s !== part.fromSegment))}
            />
          ))}
        </ol>
      ) : (
        <p className="session-parts-one" data-testid="session-one-part">
          {parts[0] ? `${parts[0].speakerCount} ${interlocuteurWord(parts[0].speakerCount)} dans cette diarisation.` : "Aucun tour à découper."}
        </p>
      )}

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
          disabled={locked || result.segments.length < 2}
          onClick={() => {
            const found = startsForPartCount(result, partCount);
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
          {turns.slice(1).map((turn, i) => {
            const index = result.segments.findIndex((s) => Math.abs(s.start - turn.start) < 0.05 && s.speakerId === turn.speakerId);
            if (index <= 0) return null;
            return (
              <option key={`${turn.start}-${i}`} value={String(index)}>
                {clock(Math.round(turn.start * 1000))} · {turn.speaker} · {turn.text.slice(0, 42)}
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
            const why = partCutRefusal(result, starts, index);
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
          <button type="button" className="ghost-btn" disabled={locked} onClick={() => { setStarts(auto); setManual(false); setReady([]); }}>
            Rétablir les coupes de la diarisation
          </button>
        ) : null}
      </div>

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
  ready,
  locked,
  onResume,
  onDrop,
}: {
  part: DiarizationPart;
  ready: Ready | null;
  locked: boolean;
  onResume: (resume: PartResume) => void;
  onDrop?: () => void;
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
      {part.preview ? <p className="session-part-preview">{part.preview}</p> : null}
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
        {onDrop ? (
          <button type="button" className="ghost-btn" disabled={locked} onClick={onDrop}>
            Retirer la coupe
          </button>
        ) : null}
      </div>
    </li>
  );
}
