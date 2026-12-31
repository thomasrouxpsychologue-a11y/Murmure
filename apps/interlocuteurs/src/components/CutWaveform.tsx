"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { formatTime, tickStep, type Piece } from "../lib/cut-plan";

export type View = { start: number; span: number };
export type TapMode = "cut" | "seek";

type Props = {
  peaks: Uint8Array;
  peaksPerSec: number;
  durationMs: number;
  cuts: number[];
  pieces: Piece[];
  selected: number | null;
  timeMs: number;
  view: View;
  mode: TapMode;
  disabled: boolean;
  onView: (v: View) => void;
  onSeek: (ms: number) => void;
  /** Adds a cut and returns its index, or -1. */
  onAdd: (ms: number) => number;
  onMove: (index: number, ms: number) => void;
  onSelect: (index: number) => void;
  onRemove: (index: number) => void;
};

const AXIS = 28;
const HANDLE = 22;
export const MIN_SPAN_MS = 2000;

export function clampView(v: View, durationMs: number): View {
  const span = Math.max(Math.min(MIN_SPAN_MS, durationMs), Math.min(durationMs, v.span));
  return { span, start: Math.max(0, Math.min(durationMs - span, v.start)) };
}

function peakIn(peaks: Uint8Array, perSec: number, a: number, b: number): number {
  const i0 = Math.max(0, Math.floor((a * perSec) / 1000));
  const i1 = Math.min(peaks.length, Math.max(i0 + 1, Math.ceil((b * perSec) / 1000)));
  let m = 0;
  for (let i = i0; i < i1; i++) if (peaks[i]! > m) m = peaks[i]!;
  return m / 255;
}

function setup(c: HTMLCanvasElement, w: number, h: number) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  const g = c.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return g;
}

type Drag =
  | { kind: "cut"; index: number; offset: number }
  | { kind: "seek" }
  | { kind: "pan"; x: number; start: number; moved: boolean }
  | { kind: "new"; x: number; y: number; touch: boolean };

export function CutWaveform(p: Props) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const mini = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const drag = useRef<Drag | null>(null);
  const latest = useRef(p);
  latest.current = p;
  const gain = useRef(1);

  useEffect(() => {
    let m = 1;
    for (let i = 0; i < p.peaks.length; i++) if (p.peaks[i]! > m) m = p.peaks[i]!;
    gain.current = Math.min(4, 255 / m);
  }, [p.peaks]);

  useEffect(() => {
    const el = box.current!;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    const wheel = (e: WheelEvent) => {
      const { view, durationMs, onView } = latest.current;
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const f = (e.clientX - r.left) / r.width;
        const span = clampView({ start: 0, span: view.span * Math.exp(e.deltaY * 0.01) }, durationMs).span;
        onView(clampView({ span, start: view.start + f * (view.span - span) }, durationMs));
      } else if (view.span < durationMs && (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey)) {
        e.preventDefault();
        onView(clampView({ ...view, start: view.start + ((e.deltaX || e.deltaY) / r.width) * view.span }, durationMs));
      }
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener("wheel", wheel);
    };
  }, []);

  const { peaks, peaksPerSec, durationMs, cuts, pieces, selected, timeMs, view } = p;
  const { w, h } = size;
  const zoomed = view.span < durationMs - 1;

  useEffect(() => {
    if (!w || !h || !canvas.current) return;
    const g = setup(canvas.current, w, h);
    const x = (ms: number) => ((ms - view.start) / view.span) * w;
    const top = AXIS;
    const mid = top + HANDLE + (h - top - HANDLE - 20) / 2;
    const amp = (h - top - HANDLE - 20) / 2;

    // Alternate shading per kept piece. A deleted piece leaves a hole.
    for (const piece of pieces) {
      const a = Math.max(0, x(piece.startMs));
      const b = Math.min(w, x(piece.endMs));
      if (b <= a) continue;
      g.fillStyle = piece.index % 2 ? "rgba(125,184,138,0.10)" : "rgba(243,239,228,0.03)";
      g.fillRect(a, top, b - a, h - top);
    }

    // Time axis.
    g.fillStyle = "rgba(8,14,11,0.7)";
    g.fillRect(0, 0, w, AXIS);
    const step = tickStep(view.span, w);
    g.font = "12px system-ui, sans-serif";
    g.textBaseline = "middle";
    for (let t = Math.ceil(view.start / (step / 5)) * (step / 5); t <= view.start + view.span; t += step / 5) {
      const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
      const px = Math.round(x(t)) + 0.5;
      g.fillStyle = major ? "rgba(243,239,228,0.6)" : "rgba(243,239,228,0.25)";
      g.fillRect(px, major ? AXIS - 8 : AXIS - 4, 1, major ? 8 : 4);
      if (major) {
        g.fillStyle = "rgba(243,239,228,0.8)";
        g.fillText(formatTime(t, step < 1000), px + 4, 11);
        g.fillStyle = "rgba(243,239,228,0.06)";
        g.fillRect(px, top, 1, h - top);
      }
    }

    // Waveform.
    let pieceAt = 0;
    for (let px = 0; px < w; px += 2) {
      const a = view.start + (px / w) * view.span;
      const b = a + (2 / w) * view.span;
      while (pieceAt < pieces.length && pieces[pieceAt]!.endMs <= a) pieceAt++;
      const piece = pieces[pieceAt];
      const inside = piece !== undefined && a >= piece.startMs && a < piece.endMs;
      const v = Math.max(1, Math.min(1, peakIn(peaks, peaksPerSec, a, b) * gain.current) * amp);
      g.fillStyle = !inside ? "rgba(227,214,187,0.28)" : piece.index % 2 ? "#8fc79b" : "#e3d6bb";
      g.fillRect(px, mid - v, 1.6, v * 2);
    }

    // Piece numbers.
    g.font = "600 12px system-ui, sans-serif";
    for (const piece of pieces) {
      const a = Math.max(0, x(piece.startMs));
      const b = Math.min(w, x(piece.endMs));
      if (pieces.length > 1 && b - a > 34) {
        g.fillStyle = "rgba(243,239,228,0.65)";
        g.textAlign = "center";
        g.fillText(b - a > 90 ? `Morceau ${piece.index + 1}` : String(piece.index + 1), (a + b) / 2, h - 11);
        g.textAlign = "left";
      }
    }

    // Cut points. Hundreds of them seen from afar are thin lines.
    const dense = cuts.length > 200 && (cuts.length * view.span) / durationMs > w / 6;
    let drawn = -Infinity;
    cuts.forEach((c, i) => {
      const px = x(c);
      if (px < -60 || px > w + 60) return;
      const on = i === selected;
      if (dense && !on) {
        if (px - drawn < 6) return;
        drawn = px;
        g.fillStyle = "rgba(224,123,69,0.4)";
        g.fillRect(px - 0.5, top, 1, h - top);
        return;
      }
      g.fillStyle = on ? "#ffb27a" : "#e07b45";
      g.fillRect(px - (on ? 1.5 : 1), top, on ? 3 : 2, h - top);
      const label = formatTime(c);
      const roomy = on || ((i === 0 || px - x(cuts[i - 1]!) > 64) && (i === cuts.length - 1 || x(cuts[i + 1]!) - px > 64));
      const lw = roomy ? g.measureText(label).width + 12 : 12;
      const lx = Math.max(0, Math.min(w - lw, px - lw / 2));
      g.beginPath();
      if (g.roundRect) g.roundRect(lx, top + 2, lw, HANDLE - 4, 5);
      else g.rect(lx, top + 2, lw, HANDLE - 4);
      g.fill();
      if (roomy) {
        g.fillStyle = "#1a0f08";
        g.fillText(label, lx + 6, top + 2 + (HANDLE - 4) / 2 + 0.5);
      }
    });

    // Playhead.
    const tx = x(timeMs);
    if (tx >= -1 && tx <= w + 1) {
      g.fillStyle = "#ffffff";
      g.fillRect(Math.min(w - 2, tx - 1), AXIS - 8, 2, h - AXIS + 8);
      g.beginPath();
      g.moveTo(tx - 6, AXIS - 10);
      g.lineTo(tx + 6, AXIS - 10);
      g.lineTo(tx, AXIS - 2);
      g.fill();
    }
  }, [w, h, peaks, peaksPerSec, durationMs, cuts, pieces, selected, timeMs, view]);

  useEffect(() => {
    if (!zoomed || !w || !mini.current) return;
    const mh = 40;
    const g = setup(mini.current, w, mh);
    g.fillStyle = "rgba(227,214,187,0.55)";
    for (let px = 0; px < w; px += 2) {
      const v = Math.max(1, Math.min(1, peakIn(peaks, peaksPerSec, (px / w) * durationMs, ((px + 2) / w) * durationMs) * gain.current) * 17);
      g.fillRect(px, mh / 2 - v, 1.5, v * 2);
    }
    g.fillStyle = "#e07b45";
    for (const c of cuts) g.fillRect((c / durationMs) * w, 0, 1.5, mh);
    g.fillStyle = "#fff";
    g.fillRect((timeMs / durationMs) * w, 0, 1.5, mh);
    const vx = (view.start / durationMs) * w;
    const vw = Math.max(6, (view.span / durationMs) * w);
    g.fillStyle = "rgba(255,255,255,0.14)";
    g.fillRect(vx, 0, vw, mh);
    g.strokeStyle = "rgba(255,255,255,0.8)";
    g.lineWidth = 1.5;
    g.strokeRect(vx + 0.75, 0.75, vw - 1.5, mh - 1.5);
  }, [zoomed, w, peaks, peaksPerSec, durationMs, cuts, timeMs, view]);

  const local = (e: PointerEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width };
  };
  const at = (x: number, width: number) => Math.max(0, Math.min(durationMs, view.start + (x / width) * view.span));
  const snap = (ms: number) => Math.round(ms / (view.span > 120_000 ? 100 : 10)) * 10;

  function down(e: PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary || e.button > 0) return;
    const { x, y, w } = local(e);
    const touch = e.pointerType !== "mouse";
    e.currentTarget.setPointerCapture(e.pointerId);
    if (y < AXIS) {
      drag.current = { kind: "seek" };
      p.onSeek(at(x, w));
      return;
    }
    if (!p.disabled) {
      let best = -1;
      let dist = y < AXIS + HANDLE + 8 ? (touch ? 26 : 18) : touch ? 16 : 8;
      cuts.forEach((c, i) => {
        const d = Math.abs(((c - view.start) / view.span) * w - x);
        if (d <= dist) {
          dist = d;
          best = i;
        }
      });
      if (best >= 0) {
        drag.current = { kind: "cut", index: best, offset: cuts[best]! - at(x, w) };
        p.onSelect(best);
        return;
      }
    }
    if (p.mode === "cut" && !p.disabled) {
      if (touch) {
        drag.current = { kind: "new", x, y, touch };
        return;
      }
      const i = p.onAdd(snap(at(x, w)));
      drag.current = i >= 0 ? { kind: "cut", index: i, offset: 0 } : null;
      return;
    }
    if (zoomed) drag.current = { kind: "pan", x, start: view.start, moved: false };
    else {
      drag.current = { kind: "seek" };
      p.onSeek(at(x, w));
    }
  }

  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || !e.isPrimary) return;
    const { x, y, w } = local(e);
    if (d.kind === "seek") p.onSeek(at(x, w));
    else if (d.kind === "cut") p.onMove(d.index, snap(at(x, w) + d.offset));
    else if (d.kind === "pan") {
      if (Math.abs(x - d.x) > 5) d.moved = true;
      if (d.moved) p.onView(clampView({ span: view.span, start: d.start - ((x - d.x) / w) * view.span }, durationMs));
    } else if (Math.abs(x - d.x) > 10 && Math.abs(x - d.x) > Math.abs(y - d.y)) {
      const i = p.onAdd(snap(at(x, w)));
      drag.current = i >= 0 ? { kind: "cut", index: i, offset: 0 } : null;
    }
  }

  function up(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    const { x, w } = local(e);
    if (d.kind === "new") p.onAdd(snap(at(x, w)));
    else if (d.kind === "pan" && !d.moved) p.onSeek(at(x, w));
  }

  function key(e: KeyboardEvent<HTMLDivElement>) {
    const dir = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (dir) {
      e.preventDefault();
      const step = (e.shiftKey ? 1000 : 100) * dir;
      if (selected !== null && cuts[selected] !== undefined && !p.disabled) p.onMove(selected, cuts[selected]! + step);
      else p.onSeek(timeMs + step * 10);
    } else if ((e.key === "Delete" || e.key === "Backspace") && selected !== null && !p.disabled) {
      e.preventDefault();
      p.onRemove(selected);
    }
  }

  const miniMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const { x, w } = local(e);
    p.onView(clampView({ span: view.span, start: (x / w) * durationMs - view.span / 2 }, durationMs));
  };

  return (
    <div className="cut-wave-wrap">
      <div
        ref={box}
        className={`cut-wave mode-${p.mode}`}
        tabIndex={0}
        role="application"
        aria-label={`Forme d’onde, ${formatTime(durationMs)}, ${pieces.length} morceau${pieces.length > 1 ? "x" : ""}`}
        data-testid="cut-wave"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={() => (drag.current = null)}
        onKeyDown={key}
      >
        <canvas ref={canvas} />
      </div>
      {zoomed ? (
        <canvas
          ref={mini}
          className="cut-mini"
          aria-label="Vue d’ensemble : faites glisser pour vous déplacer"
          data-testid="cut-mini"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            miniMove(e);
          }}
          onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && miniMove(e)}
        />
      ) : null}
    </div>
  );
}
