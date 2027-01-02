"use client";

import { useMemo, useState } from "react";
import {
  autoCutProposal,
  cutsForPartCount,
  cutsFromEndMarker,
  cutsFromMarkers,
  findCutByClock,
  findCutByPassage,
  listNarrationPoints,
  type NarrationPoint,
} from "../lib/session-parts";

type Props = {
  source: string;
  cutLines: number[];
  autoCuts: boolean;
  customized: boolean;
  canRestoreAuto?: boolean;
  onCutAt: (line: number) => void;
  onRemoveCut: (line: number) => void;
  onMoveCut?: (from: number, to: number) => void;
  onRestoreAuto?: () => void;
  onAutoCut?: () => void;
  onCutInto?: (cuts: number[], partCount: number) => void;
  onRedoDetect?: () => void;
};

const PAGE = 24;

function pointLabel(point: NarrationPoint, full?: string): string {
  const who = point.speaker ? point.speaker : "Passage";
  const time = point.time ? `${point.time} · ` : "";
  const body = (full ?? point.preview)
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return `${time}${who} — ${body}`;
}

/** Cut a diarization by clock, by a narration passage, or by a point in the text. */
export function SessionCutBar({
  source,
  cutLines,
  autoCuts,
  customized,
  canRestoreAuto,
  onCutAt,
  onRemoveCut,
  onMoveCut,
  onRestoreAuto,
  onAutoCut,
  onCutInto,
  onRedoDetect,
}: Props) {
  const [clock, setClock] = useState("");
  const [passage, setPassage] = useState("");
  const [partCount, setPartCount] = useState("2");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showPoints, setShowPoints] = useState(false);
  const [shown, setShown] = useState(PAGE);
  const [movingFrom, setMovingFrom] = useState<number | null>(null);
  const [markerStart, setMarkerStart] = useState<number | null>(null);
  const [markerEnd, setMarkerEnd] = useState<number | null>(null);
  const [markerShown, setMarkerShown] = useState(PAGE);
  const points = useMemo(() => listNarrationPoints(source), [source]);
  const turnTexts = useMemo(() => {
    const lines = source.replace(/\r\n?/g, "\n").split("\n");
    return points.map((point, index) => {
      const end = points[index + 1]?.line ?? lines.length;
      return lines.slice(Math.max(0, point.line), end).join("\n").trim();
    });
  }, [points, source]);
  const lineCount = source.replace(/\r\n?/g, "\n").split("\n").length;

  function applyLookup(result: ReturnType<typeof findCutByClock>) {
    if (!result.ok) {
      setNotice(null);
      setError(result.error);
      return;
    }
    if (movingFrom != null) {
      placeMovedCut(result.line);
      return;
    }
    if (cutLines.includes(result.line)) {
      setNotice(null);
      setError("Une coupe existe déjà à cet endroit.");
      return;
    }
    setError(null);
    setNotice(
      result.matches > 1
        ? `Coupe placée. ${result.matches} passages correspondaient : le premier a été retenu.`
        : "Coupe placée. Chaque partie garde ses notes et son résumé.",
    );
    onCutAt(result.line);
  }

  function applyMarkers(start: number, end: number) {
    const found = cutsFromMarkers(source, start, end, cutLines);
    if (!found.ok) {
      setNotice(null);
      setError(found.error);
      return;
    }
    setError(null);
    setNotice("Le texte entre le marqueur de début et le marqueur de fin est une partie distincte.");
    onCutInto?.(found.cuts, found.cuts.length + 1);
  }

  function applyEndMarker(end: number) {
    const found = cutsFromEndMarker(source, end, cutLines);
    if (!found.ok) {
      setNotice(null);
      setError(found.error);
      return;
    }
    setError(null);
    setNotice(
      "La partie en cours s’arrête à ce marqueur de fin. Le texte suivant commence la partie suivante.",
    );
    onCutInto?.(found.cuts, found.cuts.length + 1);
  }

  /** An end after the previous end closes the current selection. The old start must not stay attached. */
  function placeEndMarker(line: number) {
    setError(null);
    if (markerEnd != null && line > markerEnd) {
      setMarkerStart(null);
      setMarkerEnd(line);
      applyEndMarker(line);
      return;
    }
    setMarkerEnd(line);
    if (markerStart != null) applyMarkers(markerStart, line);
    else applyEndMarker(line);
  }

  /** A start after the previous end opens the next part. The old end must not stay attached. */
  function placeStartMarker(line: number) {
    setError(null);
    if (markerEnd != null && line > markerEnd) {
      setMarkerStart(line);
      setMarkerEnd(null);
      setNotice("Marqueur de début de la partie suivante posé dans le texte.");
      return;
    }
    setMarkerStart(line);
    if (markerEnd != null) applyMarkers(line, markerEnd);
    else setNotice("Marqueur de début posé dans le texte.");
  }

  function placeMovedCut(line: number) {
    if (movingFrom == null || !onMoveCut) return;
    if (line === movingFrom) {
      setNotice(null);
      setError("Choisissez un autre endroit pour déplacer cette coupe.");
      return;
    }
    if (cutLines.includes(line)) {
      setNotice(null);
      setError("Une coupe existe déjà à cet endroit.");
      return;
    }
    setError(null);
    setNotice("Coupe déplacée. Chaque partie garde ses notes et son résumé.");
    onMoveCut(movingFrom, line);
    setMovingFrom(null);
  }

  return (
    <section className="session-cut" aria-label="Couper la diarisation">
      <p className="session-cut-kicker">Couper la diarisation</p>
      <h2 className="session-cut-title">Autant de parties et de résumés que vous voulez</h2>
      <p className="pipeline-note">
        Découpez automatiquement d’après le texte, y compris les mots de début
        comme bonjour ou bonsoir, les mots de fin comme au revoir, à bientôt
        ou bonne journée, et un changement de noms ou de prénoms. Vous pouvez
        aussi indiquer le nombre de parties, poser un marqueur de fin dans le
        texte pour arrêter la partie en cours, poser un marqueur de début et
        un marqueur de fin, ou couper à un horodatage, à un passage, ou à un
        point du texte. Ensuite, déplacez, ajoutez ou retirez une coupe.
      </p>

      <div className="session-cut-auto">
        <button
          type="button"
          className="solid-btn"
          data-testid="session-cut-auto"
          onClick={() => {
            const proposal = autoCutProposal(source);
            setError(null);
            setNotice(proposal.message);
            if (proposal.multiple) onAutoCut?.();
          }}
        >
          Découper automatiquement d’après le texte
        </button>
        <p className="pipeline-note">
          Murmure lit les titres, les dates, les séparateurs, les mots de début
          et de fin, les noms et prénoms des interlocuteurs, et le contenu de
          la narration. Une formule au milieu d’un tour, ou un changement de
          personnes, peut aussi séparer deux séances.
        </p>
        {onRedoDetect ? (
          <button
            type="button"
            className="ghost-btn"
            data-testid="session-redo-detect"
            onClick={() => {
              const proposal = autoCutProposal(source);
              setError(null);
              setNotice(
                proposal.multiple
                  ? `Détection relancée : ${proposal.message}`
                  : "Détection relancée. Ce texte forme une seule partie.",
              );
              onRedoDetect();
            }}
          >
            Relancer la détection
          </button>
        ) : null}
      </div>

      <div className="session-cut-fields">
        <label className="field">
          <span>Nombre de parties</span>
          <input
            data-testid="session-cut-count"
            inputMode="numeric"
            autoComplete="off"
            placeholder="3"
            value={partCount}
            onChange={(e) => setPartCount(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="solid-btn"
          data-testid="session-cut-count-go"
          onClick={() => {
            const found = cutsForPartCount(source, partCount);
            if (!found.ok) {
              setNotice(null);
              setError(found.error);
              return;
            }
            setError(null);
            setNotice(
              `${found.partCount} parties. Chaque partie garde ses notes et son résumé.`,
            );
            onCutInto?.(found.cuts, found.partCount);
          }}
        >
          Découper en ce nombre de parties
        </button>
      </div>

      <div className="session-cut-fields">
        <label className="field">
          <span>Horodatage</span>
          <input
            data-testid="session-cut-time"
            inputMode="numeric"
            autoComplete="off"
            placeholder="12:30 ou 1:05:00"
            value={clock}
            onChange={(e) => setClock(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="solid-btn"
          data-testid="session-cut-time-go"
          onClick={() => applyLookup(findCutByClock(source, clock))}
        >
          Couper à cet instant
        </button>
      </div>

      <div className="session-cut-fields">
        <label className="field">
          <span>Passage de la narration</span>
          <input
            data-testid="session-cut-passage"
            autoComplete="off"
            placeholder="Quelques mots du passage"
            value={passage}
            onChange={(e) => setPassage(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="solid-btn"
          data-testid="session-cut-passage-go"
          onClick={() => applyLookup(findCutByPassage(source, passage))}
        >
          Couper à ce passage
        </button>
      </div>

      <div className="session-cut-markers" data-testid="session-cut-markers">
        <p className="session-cut-kicker">Marqueurs dans le texte</p>
        <p className="pipeline-note">
          Posez un marqueur de fin sur un passage : la partie en cours s’arrête
          là, même sans marqueur de début, et le texte suivant devient le début
          de la partie suivante. Un marqueur de début et un marqueur de fin
          délimitent encore le passage entre les deux.
        </p>
        <p className="status-line" role="status" data-testid="session-marker-status">
          {markerStart == null && markerEnd == null
            ? "Aucun marqueur posé."
            : `Début : ${markerStart == null ? "pas encore" : "posé"} · Fin : ${
                markerEnd == null ? "pas encore" : "posée"
              }`}
        </p>
        <ol className="session-marker-text" data-testid="session-marker-text">
          {points.slice(0, markerShown).map((point, index) => {
            const isStart = markerStart === point.line;
            const isEnd = markerEnd === point.line;
            const inside =
              markerStart != null &&
              markerEnd != null &&
              point.line >= markerStart &&
              point.line <= markerEnd;
            return (
              <li
                key={`marker-${point.line}`}
                className={
                  isStart || isEnd ? "is-marker" : inside ? "is-inside" : undefined
                }
              >
                <p>
                  {isStart ? <span className="session-marker-flag">Début · </span> : null}
                  {isEnd ? <span className="session-marker-flag">Fin · </span> : null}
                  {pointLabel(point, turnTexts[index])}
                </p>
                <span className="session-cut-mark-actions">
                  <button
                    type="button"
                    className={isStart ? "solid-btn" : "ghost-btn"}
                    data-testid={`session-marker-start-${point.line}`}
                    onClick={() => placeStartMarker(point.line)}
                  >
                    {isStart ? "Début posé" : "Marqueur de début"}
                  </button>
                  <button
                    type="button"
                    className={isEnd ? "solid-btn" : "ghost-btn"}
                    data-testid={`session-marker-end-${point.line}`}
                    onClick={() => placeEndMarker(point.line)}
                  >
                    {isEnd ? "Fin posée" : "Marqueur de fin"}
                  </button>
                </span>
              </li>
            );
          })}
          {points.length > markerShown ? (
            <li>
              <button
                type="button"
                className="ghost-btn"
                onClick={() => setMarkerShown((n) => n + PAGE)}
              >
                Afficher d’autres passages
              </button>
            </li>
          ) : null}
          {!points.length ? (
            <li>
              <p className="pipeline-note">Aucun tour de parole distinct. Coupez à un passage.</p>
            </li>
          ) : null}
        </ol>
        <button
          type="button"
          className="solid-btn"
          data-testid="session-marker-apply"
          disabled={markerEnd == null}
          onClick={() => {
            if (markerEnd == null) return;
            if (markerStart != null) applyMarkers(markerStart, markerEnd);
            else applyEndMarker(markerEnd);
          }}
        >
          Délimiter cette partie
        </button>
      </div>

      <button
        type="button"
        className="ghost-btn"
        aria-expanded={showPoints}
        onClick={() => setShowPoints((v) => !v)}
      >
        {showPoints ? "Masquer les points du texte" : "Choisir un point dans le texte"}
      </button>

      {movingFrom != null ? (
        <p className="status-line" role="status">
          Choisissez le nouvel endroit de la coupe : un point du texte, un
          passage, ou un horodatage.
        </p>
      ) : null}

      {showPoints || movingFrom != null ? (
        <ol className="session-cut-points">
          {points.slice(0, shown).map((point) => {
            const already = cutLines.includes(point.line);
            const tooSoon = point.line <= 0 || point.line >= lineCount;
            const moving = movingFrom != null;
            return (
              <li key={point.line}>
                <p>{pointLabel(point)}</p>
                <button
                  type="button"
                  className="ghost-btn"
                  data-testid={`session-cut-point-${point.line}`}
                  disabled={tooSoon || (already && point.line !== movingFrom) || point.line === movingFrom}
                  onClick={() => {
                    if (moving) {
                      placeMovedCut(point.line);
                      return;
                    }
                    setError(null);
                    setNotice("Coupe placée. Chaque partie garde ses notes et son résumé.");
                    onCutAt(point.line);
                  }}
                >
                  {point.line === movingFrom
                    ? "Coupe actuelle"
                    : already
                      ? "Déjà coupé ici"
                      : moving
                        ? "Déplacer ici"
                        : "Couper ici"}
                </button>
              </li>
            );
          })}
          {points.length > shown ? (
            <li>
              <button type="button" className="ghost-btn" onClick={() => setShown((n) => n + PAGE)}>
                Afficher d’autres points
              </button>
            </li>
          ) : null}
          {!points.length ? (
            <li>
              <p className="pipeline-note">Aucun tour de parole distinct. Coupez à un passage.</p>
            </li>
          ) : null}
        </ol>
      ) : null}

      {cutLines.length ? (
        <ul className="session-cut-marks" aria-label="Coupes en place">
          {cutLines.map((line, i) => (
            <li key={line}>
              <span>
                Coupe {i + 1}
                {autoCuts && !customized ? " · automatique" : " · à la main"}
              </span>
              <span className="session-cut-mark-actions">
                {onMoveCut ? (
                  <button
                    type="button"
                    className="ghost-btn"
                    data-testid={`session-cut-move-${line}`}
                    onClick={() => {
                      setError(null);
                      setMovingFrom(line);
                      setShowPoints(true);
                      setNotice("Choisissez le nouvel endroit de cette coupe.");
                    }}
                  >
                    Déplacer cette coupe
                  </button>
                ) : null}
                <button
                  type="button"
                  className="ghost-btn"
                  data-testid={`session-cut-remove-${line}`}
                  onClick={() => {
                    if (movingFrom === line) setMovingFrom(null);
                    onRemoveCut(line);
                  }}
                >
                  Retirer cette coupe
                </button>
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {customized && canRestoreAuto && onRestoreAuto ? (
        <button type="button" className="ghost-btn" onClick={onRestoreAuto}>
          Rétablir les coupes automatiques
        </button>
      ) : null}

      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="status-line" role="status">
          {notice}
        </p>
      ) : null}
    </section>
  );
}
