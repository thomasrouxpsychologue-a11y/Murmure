"use client";

import { useMemo, useState } from "react";
import { SESSION_AUDIO_SECONDS } from "../lib/audio-limits";
import { formatClockSec } from "../lib/export-diarization";
import type { DiarizationResult, DiarizationSegment } from "../lib/diarization-types";
import { speakerColor } from "./SpeakerEditor";

type Props = {
  result: DiarizationResult;
};

const SEGMENTS_PAGE = 300;
const BARS = 600;

/** Over many hours, neighbouring segments of one speaker share a bar. */
function thinBars(segments: DiarizationSegment[], duration: number): DiarizationSegment[] {
  const cell = duration / BARS;
  const bars: DiarizationSegment[] = [];
  for (const s of segments) {
    const last = bars[bars.length - 1];
    if (last && Math.floor(last.start / cell) === Math.floor(s.start / cell)) {
      last.end = Math.max(last.end, s.end);
      last.overlap = last.overlap || s.overlap;
    } else bars.push({ ...s });
  }
  return bars;
}

export function DiarizationTimeline({ result }: Props) {
  const duration = Math.max(result.durationSec, 0.1);
  const indexOf = new Map(result.speakers.map((s, i) => [s.id, i]));
  const labelOf = new Map(result.speakers.map((s) => [s.id, s.label]));
  const long = result.durationSec > SESSION_AUDIO_SECONDS;
  const [count, setCount] = useState(SEGMENTS_PAGE);
  const bars = useMemo(() => (long ? thinBars(result.segments, duration) : result.segments), [long, result.segments, duration]);
  const listed = long ? result.segments.slice(0, count) : result.segments;

  return (
    <div className="timeline" aria-label="Frise temporelle">
      <div className="timeline-track" role="img" aria-label="Segments par locuteur">
        {bars.map((seg) => {
          const idx = indexOf.get(seg.speakerId) ?? 0;
          const left = (seg.start / duration) * 100;
          const width = Math.max(((seg.end - seg.start) / duration) * 100, 0.35);
          return (
            <span
              key={seg.id}
              className={`timeline-bar${seg.overlap ? " is-overlap" : ""}${seg.shortTurn ? " is-short" : ""}`}
              style={{
                left: `${left}%`,
                width: `${width}%`,
                background: speakerColor(idx),
              }}
              title={`${labelOf.get(seg.speakerId) ?? "Locuteur"} · ${formatClockSec(seg.start)}–${formatClockSec(seg.end)}${seg.overlap ? " · chevauchement" : ""}${seg.shortTurn ? " · tour court" : ""}${seg.confidence != null ? ` · conf. ${Math.round(seg.confidence * 100)}%` : ""}`}
            />
          );
        })}
      </div>
      <div className="timeline-scale">
        <span>{formatClockSec(0)}</span>
        <span>{formatClockSec(duration / 2)}</span>
        <span>{formatClockSec(duration)}</span>
      </div>

      <ol className="segment-list">
        {listed.map((seg) => {
          const idx = indexOf.get(seg.speakerId) ?? 0;
          const label = labelOf.get(seg.speakerId) ?? "Locuteur";
          return (
            <li
              key={seg.id}
              className={`segment-card${seg.overlap ? " is-overlap" : ""}`}
            >
              <div className="segment-meta">
                <span
                  className="speaker-pill"
                  style={{ borderColor: speakerColor(idx), color: speakerColor(idx) }}
                >
                  {label}
                </span>
                <time>
                  {formatClockSec(seg.start)}–{formatClockSec(seg.end)}
                </time>
                {seg.shortTurn ? (
                  <span className="badge badge-short">court</span>
                ) : null}
                {seg.overlap ? (
                  <span className="badge badge-overlap">chevauchement</span>
                ) : null}
                {seg.confidence != null ? (
                  <span
                    className="badge badge-conf"
                    title="Confiance du segment"
                  >
                    {Math.round(seg.confidence * 100)}%
                  </span>
                ) : null}
              </div>
              <p className="segment-text">{seg.text}</p>
            </li>
          );
        })}
      </ol>
      {listed.length < result.segments.length ? (
        <button type="button" className="ghost-btn" onClick={() => setCount((c) => c + SEGMENTS_PAGE)}>
          Afficher la suite ({result.segments.length - listed.length} segments restants)
        </button>
      ) : null}
    </div>
  );
}
