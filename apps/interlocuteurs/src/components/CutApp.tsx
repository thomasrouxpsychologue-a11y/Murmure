"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { isAuthSessionError, reopenPrivateAppSession } from "../lib/api-fetch";
import { attachSniffedMetaToPickedFile } from "../lib/audio-file";
import { MAX_AUDIO_SECONDS, sizeCap, STAGE_TOTAL_BYTES, UPLOAD_MAX_BYTES } from "../lib/audio-limits";
import { CutSession, exportBudget, type CutFile, type Progress } from "../lib/cut-client";
import { detectSurface, handOffPiece, type ImportSurface } from "../lib/cut-handoff";
import {
  cutRange,
  cutsOf,
  dropPiece,
  fileBase,
  formatTime,
  LIST_PAGE,
  movePieceCut,
  parseTime,
  pieceName,
  piecesOf,
  removePieceCut,
  splitEqual,
  splitEvery,
  splitPieceAt,
  wholeFile,
  type CutFormat,
  type Piece,
  type SplitResult,
} from "../lib/cut-plan";
import { CutPlayer, type PlayerState } from "../lib/cut-player";
import { importQueue } from "../lib/import-queue";
import { PLAUD_FILE_ACCEPT, validatePlaudAudioFile } from "../lib/plaud-audio";
import { zipFiles } from "../lib/zip-store";
import { clampView, CutWaveform, MIN_SPAN_MS, type TapMode, type View } from "./CutWaveform";
import "./decoupe.css";


type Loaded = { session: CutSession; file: File; note: string | null };
type Busy = { message: string; share: number | null };
type Ready = { url: string; name: string; size: number };
type Saved = { loaded: Loaded; pieces: Piece[]; format: CutFormat; surface: ImportSurface };

/** Survives a trip to an import page, so the cuts are still there on return. */
let kept: Saved | null = null;

const sizeLabel = (n: number) =>
  n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} Ko` : n < 1024 ** 3 ? `${(n / (1024 * 1024)).toFixed(1).replace(".", ",")} Mo` : `${(n / 1024 ** 3).toFixed(2).replace(".", ",")} Go`;
const pieceKey = (p: Piece, f: CutFormat) => `${p.startMs}-${p.endMs}-${f}`;

function messageOf(err: unknown): string {
  const m = err instanceof Error ? err.message : "Une erreur est survenue.";
  return /failed to fetch|load failed|networkerror/i.test(m) ? "Connexion interrompue. Vérifiez le réseau puis réessayez." : m;
}

function save(r: Ready) {
  const a = document.createElement("a");
  a.href = r.url;
  a.download = r.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function Bar({ busy, onCancel }: { busy: Busy; onCancel: () => void }) {
  return (
    <div className="cut-busy">
      <div className="cut-busy-row">
        <p role="status">{busy.message}</p>
        <button type="button" id="cut-stop" className="stop-btn" onClick={onCancel}>Arrêter</button>
      </div>
      <div className={`cut-bar${busy.share === null ? " is-idle" : ""}`} aria-hidden>
        <span style={busy.share === null ? undefined : { width: `${Math.max(3, busy.share * 100)}%` }} />
      </div>
    </div>
  );
}

/** Moves through a long list one page at a time. */
function Pager({ page, total, what, onPage }: { page: number; total: number; what: string; onPage: (p: number) => void }) {
  if (total <= LIST_PAGE) return null;
  return (
    <div className="cut-pager">
      <button type="button" className="cut-btn cut-icon" aria-label={`Page précédente (${what})`} disabled={page === 0} onClick={() => onPage(page - 1)}>‹</button>
      <span>{page * LIST_PAGE + 1}–{Math.min(total, (page + 1) * LIST_PAGE)} sur {total}</span>
      <button type="button" className="cut-btn cut-icon" aria-label={`Page suivante (${what})`} disabled={(page + 1) * LIST_PAGE >= total} onClick={() => onPage(page + 1)}>›</button>
    </div>
  );
}

function TimeField({ ms, label, disabled, onCommit }: { ms: number; label: string; disabled: boolean; onCommit: (ms: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  const commit = () => {
    if (text === null) return;
    const v = parseTime(text);
    if (text !== formatTime(ms)) onCommit(v ?? NaN);
    setText(null);
  };
  return (
    <input
      className="cut-input cut-time"
      aria-label={label}
      value={text ?? formatTime(ms)}
      disabled={disabled}
      autoComplete="off"
      spellCheck={false}
      enterKeyHint="done"
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") setText(null);
      }}
    />
  );
}

export function CutApp() {
  const router = useRouter();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [pieces, setPiecesState] = useState<Piece[]>([]);
  const piecesRef = useRef<Piece[]>([]);
  const [undo, setUndo] = useState<Piece[] | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [view, setView] = useState<View>({ start: 0, span: 1 });
  const [mode, setMode] = useState<TapMode>("cut");
  const [timeMs, setTimeMs] = useState(0);
  const [player, setPlayer] = useState<PlayerState>({ playing: false, loading: false, error: null });
  const playerRef = useRef<CutPlayer | null>(null);
  const [busy, setBusy] = useState<Busy | null>(null);
  const abort = useRef<AbortController | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [authLost, setAuthLost] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  // Feedback shows next to the control that caused it.
  const [hintAt, setHintAt] = useState<"wave" | "forms" | "list">("wave");
  const [statusAt, setStatusAt] = useState<"top" | "all" | number>("all");
  const [format, setFormat] = useState<CutFormat>("original");
  const [surface, setSurface] = useState<ImportSurface>("desktop");
  const [typed, setTyped] = useState("");
  const [fromText, setFromText] = useState("");
  const [toText, setToText] = useState("");
  const [parts, setParts] = useState("2");
  const [every, setEvery] = useState("60");
  const [ready, setReady] = useState<Record<string, Ready>>({});
  const readyRef = useRef<Record<string, Ready>>({});
  const [note, setNote] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [pageAt, setPageAt] = useState(0);

  const duration = loaded?.session.info.durationMs ?? 0;
  const cuts = useMemo(() => cutsOf(pieces, duration), [pieces, duration]);
  const page = Math.min(pageAt, Math.max(0, Math.ceil(Math.max(pieces.length, cuts.length) / LIST_PAGE) - 1));
  const from = page * LIST_PAGE;

  const setPieces = useCallback((next: Piece[]) => {
    piecesRef.current = next;
    setPiecesState(next);
  }, []);

  const forget = useCallback(() => {
    Object.values(readyRef.current).forEach((r) => URL.revokeObjectURL(r.url));
    readyRef.current = {};
    setReady({});
    setNote(null);
  }, []);

  const show = useCallback(
    (l: Loaded, next: Piece[]) => {
      const d = l.session.info.durationMs;
      setLoaded(l);
      setPieces(next.length ? next : wholeFile(d));
      setUndo(null);
      setSelected(null);
      setPageAt(0);
      setView({ start: 0, span: d });
      setTimeMs(0);
      setHint(null);
      setEvery(String(d > 20 * 60_000 ? 600 : d > 3 * 60_000 ? 60 : Math.max(1, Math.round(d / 4000))));
    },
    [setPieces],
  );

  useEffect(() => {
    if (kept) {
      show(kept.loaded, kept.pieces);
      setFormat(kept.format);
      setSurface(kept.surface);
    } else setSurface(detectSurface());
  }, [show]);

  useEffect(() => {
    if (loaded) kept = { loaded, pieces, format, surface };
  }, [loaded, pieces, format, surface]);

  useEffect(() => () => {
    abort.current?.abort();
    Object.values(readyRef.current).forEach((r) => URL.revokeObjectURL(r.url));
  }, []);

  const follow = useCallback(
    (ms: number) => setView((v) => (ms < v.start || ms > v.start + v.span ? clampView({ ...v, start: ms - v.span * 0.1 }, duration) : v)),
    [duration],
  );

  useEffect(() => {
    if (!loaded) return;
    const pl = new CutPlayer(loaded.session, loaded.file, setPlayer, (ms) => {
      setTimeMs(ms);
      if (pl.state.playing) follow(ms);
    });
    playerRef.current = pl;
    setPlayer(pl.state);
    const alive = setInterval(() => document.visibilityState === "visible" && loaded.session.ping(), 5 * 60_000);
    return () => {
      clearInterval(alive);
      pl.destroy();
      playerRef.current = null;
    };
  }, [loaded, follow]);

  /** Run one server task at a time, with progress and cancel. */
  async function task(first: string, fn: (progress: Progress, signal: AbortSignal) => Promise<void>) {
    if (abort.current) return;
    const ac = new AbortController();
    abort.current = ac;
    setError(null);
    setAuthLost(false);
    setBusy({ message: first, share: null });
    let lock: { release: () => Promise<void> } | null = null;
    try {
      const wl = (navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } }).wakeLock;
      wl?.request("screen")
        .then((l) => {
          if (abort.current === ac) lock = l;
          else return l.release();
        })
        .catch(() => undefined);
      await fn((message, share) => !ac.signal.aborted && setBusy({ message, share }), ac.signal);
    } catch (err) {
      if (ac.signal.aborted) {
        setHint(null);
        setNote(
          loaded
            ? "Découpe arrêtée. Le fichier et vos coupes sont gardés. Les morceaux déjà prêts restent disponibles."
            : "Découpe arrêtée. Vous pouvez rouvrir le fichier.",
        );
      } else {
        setError(messageOf(err));
        setAuthLost(isAuthSessionError(err));
      }
    } finally {
      void (lock as { release: () => Promise<void> } | null)?.release().catch(() => undefined);
      abort.current = null;
      setBusy(null);
    }
  }

  function open(picked: File) {
    setStatusAt("top");
    void task("Lecture du fichier…", async (progress, signal) => {
      const file = await attachSniffedMetaToPickedFile(picked);
      const check = await validatePlaudAudioFile(file);
      if (!check.ok) throw new Error(check.detail ? `${check.error} ${check.detail}` : check.error);
      const { session, note } = await CutSession.open(file, file.name, progress, signal);
      loaded?.session.close();
      forget();
      setFormat("original");
      show({ session, file, note }, wholeFile(session.info.durationMs));
    });
  }

  /* ----- Cut points ----- */

  const select = (i: number) => {
    setSelected(i);
    if (i >= 0) setPageAt(Math.floor(i / LIST_PAGE));
  };

  const add = (ms: number): number => {
    const split = splitPieceAt(piecesRef.current, ms, duration);
    if ("error" in split) {
      setHint(split.error);
      return -1;
    }
    setPieces(split.pieces);
    const i = cutsOf(split.pieces, duration).indexOf(Math.round(ms));
    select(i);
    setHint(null);
    return i;
  };

  const move = (i: number, ms: number) => {
    const at = cutsOf(piecesRef.current, duration)[i];
    if (at === undefined) return;
    const next = movePieceCut(piecesRef.current, at, ms, duration);
    if (next !== piecesRef.current) setPieces(next);
  };

  const retype = (i: number, ms: number) => {
    const at = cutsOf(piecesRef.current, duration)[i];
    if (at === undefined) return false;
    if (!Number.isFinite(ms)) {
      setHint("Temps illisible. Exemples : 90, 1:30 ou 1:02:03,5.");
      return false;
    }
    if (ms <= 0 || ms >= duration) {
      setHint(`Choisissez un temps entre 0:00 et ${formatTime(duration)}.`);
      return false;
    }
    const want = Math.round(ms);
    const next = movePieceCut(piecesRef.current, at, want, duration);
    const moved = cutsOf(next, duration);
    if (!moved.includes(want)) {
      setHint("Trop près du début ou de la fin d’un morceau (0,5 s minimum).");
      return false;
    }
    setPieces(next);
    select(moved.indexOf(want));
    setHint(null);
    return true;
  };

  const remove = (i: number) => {
    const at = cutsOf(piecesRef.current, duration)[i];
    if (at === undefined) return;
    const next = removePieceCut(piecesRef.current, at);
    if (!next) {
      setHint("Cette coupe borde un trou. Supprimez le morceau, ou déplacez la coupe.");
      return;
    }
    setPieces(next);
    setSelected(null);
    setHint(null);
  };

  const replace = (r: SplitResult) => {
    if ("error" in r) return setHint(r.error);
    setUndo(piecesRef.current);
    setPieces(piecesOf(r.cuts, duration));
    setSelected(null);
    setPageAt(0);
    setHint(null);
  };

  const cutChosen = () => {
    const start = parseTime(fromText);
    const end = parseTime(toText);
    if (start === null || end === null) return setHint("Temps illisible. Exemples : 90, 1:30 ou 1:02:03,5.");
    const made = cutRange(piecesRef.current, start, end, duration);
    if ("error" in made) return setHint(made.error);
    setPieces(made.pieces);
    const keptPiece = made.pieces.find((p) => p.startMs === Math.round(start) && p.endMs === Math.round(end));
    if (keptPiece) {
      const edge = cutsOf(made.pieces, duration).indexOf(keptPiece.startMs);
      if (edge >= 0) select(edge);
      else setPageAt(Math.floor(keptPiece.index / LIST_PAGE));
    }
    setFromText("");
    setToText("");
    setHint(null);
    follow(start);
  };

  const drop = (index: number) => {
    setPieces(dropPiece(piecesRef.current, index));
    setSelected(null);
    setHint(null);
  };

  const submit = (fn: () => void) => (e: FormEvent) => {
    e.preventDefault();
    fn();
  };

  /* ----- Playback and view ----- */

  const seek = (ms: number) => playerRef.current?.seek(ms);
  const jump = (ms: number) => {
    seek(ms);
    follow(Math.max(0, Math.min(duration, ms)));
  };
  const toggle = () => {
    const pl = playerRef.current;
    if (!pl) return;
    if (pl.state.playing) pl.pause();
    else pl.play();
  };
  const zoom = (factor: number) => {
    const focus = selected !== null && cuts[selected] !== undefined && !player.playing ? cuts[selected]! : timeMs;
    const center = focus >= view.start && focus <= view.start + view.span ? focus : view.start + view.span / 2;
    const span = clampView({ start: 0, span: view.span / factor }, duration).span;
    setView(clampView({ span, start: center - ((center - view.start) / view.span) * span }, duration));
  };
  const pan = (dir: number) => setView(clampView({ ...view, start: view.start + dir * view.span * 0.75 }, duration));

  /* ----- Export ----- */

  /** Drop the oldest exports until `room` more bytes fit in this device's budget. */
  const makeRoom = (room: number) => {
    const kept = { ...readyRef.current };
    const budget = exportBudget();
    let held = Object.values(kept).reduce((n, r) => n + r.size, 0);
    for (const [key, r] of Object.entries(kept)) {
      if (held + room <= budget) break;
      URL.revokeObjectURL(r.url);
      held -= r.size;
      delete kept[key];
    }
    readyRef.current = kept;
    setReady(kept);
  };

  const remember = (key: string, blob: Blob, name: string): Ready => {
    makeRoom(blob.size);
    const r = { url: URL.createObjectURL(blob), name, size: blob.size };
    readyRef.current = { ...readyRef.current, [key]: r };
    setReady(readyRef.current);
    return r;
  };
  const nameOf = (p: Piece, out: CutFile) => pieceName(loaded!.session.name, p.index, pieces.length, out.ext);

  function exportOne(p: Piece) {
    const key = `${pieceKey(p, format)}-${p.index}`;
    const have = readyRef.current[key];
    if (have) return save(have);
    setStatusAt(p.index);
    void task(`Morceau ${p.index + 1}…`, async (progress, signal) => {
      // Leave room for the largest piece this export could produce.
      makeRoom(Math.min(exportBudget(), ((p.endMs - p.startMs) / 1000) * 192_000));
      const out = await loaded!.session.cut(p.startMs, p.endMs, format, (m, s) => progress(`Morceau ${p.index + 1} · ${m}`, s), signal);
      if (out.note) setNote(out.note);
      save(remember(key, out.blob, nameOf(p, out)));
    });
  }

  const allKey = `all-${format}-${cuts.join(",")}`;
  function exportAll() {
    if (!pieces.length) return;
    if (pieces.length === 1) return exportOne(pieces[0]!);
    const have = readyRef.current[allKey];
    if (have) return save(have);
    setStatusAt("all");
    void task("Préparation des morceaux…", async (progress, signal) => {
      // Earlier exports are dropped to spare memory on phones.
      forget();
      const files: { name: string; blob: Blob }[] = [];
      const maxBytes = exportBudget();
      let left = maxBytes;
      for (const p of pieces) {
        const out = await loaded!.session.cut(
          p.startMs,
          p.endMs,
          format,
          (m, s) => progress(`Morceau ${p.index + 1}/${pieces.length} · ${m}`, (p.index + (s ?? 0)) / pieces.length),
          signal,
          { spanMs: duration, maxBytes, left },
        );
        left -= out.blob.size;
        if (out.note) setNote(out.note);
        files.push({ name: nameOf(p, out), blob: out.blob });
      }
      progress("Création de l’archive…", 1);
      const zip = await zipFiles(files);
      save(remember(allKey, zip, pieceName(loaded!.session.name, 0, 1, "zip").replace(/_01\.zip$/, "_morceaux.zip")));
    });
  }

  const importFile = (p: Piece, out: CutFile) => {
    const title = `${fileBase(loaded!.session.name).replace(/[\\/]/g, " ")} – morceau ${p.index + 1}`;
    return new File([out.blob], `${title}.${out.ext}`, { type: out.mime });
  };

  function importOne(p: Piece) {
    playerRef.current?.pause();
    setStatusAt(p.index);
    void task(`Préparation du morceau ${p.index + 1}…`, async (progress, signal) => {
      forget();
      const out = await loaded!.session.cut(p.startMs, p.endMs, "import", (m, s) => progress(`Morceau ${p.index + 1} · ${m}`, s), signal);
      handOffPiece(importFile(p, out));
      router.push(`/${surface}`);
    });
  }

  /** Every piece joins the waiting list; each goes to the device's storage as soon as it is cut. */
  function importAll() {
    if (pieces.length < 2) return;
    playerRef.current?.pause();
    setStatusAt("all");
    void task("Préparation des morceaux…", async (progress, signal) => {
      forget();
      const queue = importQueue();
      await queue.restore();
      const before = queue.snapshot().items.filter((i) => i.draft).map((i) => i.id);
      try {
        for (const p of pieces) {
          const out = await loaded!.session.cut(
            p.startMs,
            p.endMs,
            "import",
            (m, s) => progress(`Morceau ${p.index + 1}/${pieces.length} · ${m}`, (p.index + (s ?? 0)) / pieces.length),
            signal,
          );
          if (signal.aborted) throw new DOMException("Annulé.", "AbortError");
          await queue.add([importFile(p, out)], null);
          if (signal.aborted) throw new DOMException("Annulé.", "AbortError");
          if (queue.unstoredBytes() > exportBudget()) {
            throw new Error("Pas assez d’espace libre sur cet appareil pour préparer tous les morceaux. Libérez de l’espace ou importez-les un par un.");
          }
        }
      } catch (err) {
        queue.cancelDrafts(before);
        throw err;
      }
      router.push(`/${surface}`);
    });
  }

  const picker = (label: string, primary: boolean) => (
    <label htmlFor="cut-file" className={`${primary ? "solid-btn" : "cut-btn"} file-picker-label${busy ? " is-disabled" : ""}`} aria-disabled={Boolean(busy)}>
      {label}
    </label>
  );

  const status = (
    <>
      {busy ? <Bar busy={busy} onCancel={() => abort.current?.abort()} /> : null}
      {!busy && note ? <p className="cut-note" role="status">{note}</p> : null}
      {error ? (
        <div className="cut-error" role="alert">
          <p>{error}</p>
          {authLost ? <button type="button" className="solid-btn" onClick={() => reopenPrivateAppSession("/decoupe")}>Rouvrir la session Cursor</button> : null}
        </div>
      ) : null}
    </>
  );

  const warning = hint ? <p className="cut-warn" role="alert">{hint}</p> : null;
  const info = loaded?.session.info;
  const locked = Boolean(busy);
  const zoomed = view.span < duration - 1;
  const all = ready[allKey];

  return (
    <div className="shell cut">
      <div className="atmosphere" aria-hidden />
      <main className="cut-main">
        {/* One input that stays mounted and keeps its value: iOS may drop a picked file otherwise. */}
        <input
          id="cut-file"
          className="file-input"
          type="file"
          accept={PLAUD_FILE_ACCEPT}
          aria-label="Fichier audio à découper"
          disabled={Boolean(busy)}
          data-testid="cut-file"
          onClick={(e) => (e.currentTarget.value = "")}
          onChange={(e) => {
            const f = e.currentTarget.files?.[0];
            if (f) open(f);
          }}
        />
        <nav className="surface-nav" aria-label="Navigation">
          <Link href="/" className="nav-home">Interlocuteurs</Link>
          <span aria-hidden>/</span>
          <span className="nav-current">Découpe</span>
          <Link href={`/${surface}`} className="nav-switch">Diarisation</Link>
        </nav>

        {!loaded || !info ? (
          <section className="cut-intro">
            <h1>Découper un audio</h1>
            <p className="lede">Ouvrez un enregistrement, placez vos coupes sur la forme d’onde, puis exportez chaque morceau ou importez-le dans Interlocuteurs.</p>
            <div
              className={`cut-drop${over ? " is-over" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(true);
              }}
              onDragLeave={() => setOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setOver(false);
                const f = e.dataTransfer.files?.[0];
                if (f && !busy) open(f);
              }}
            >
              {picker("Choisir un fichier audio", true)}
              <p>MP3, WAV, M4A, AAC, OGG, Opus, FLAC, WEBM, AIFF… Jusqu’à {MAX_AUDIO_SECONDS / 3600} h et {sizeCap(STAGE_TOTAL_BYTES)} ({sizeCap(UPLOAD_MAX_BYTES)} pour un WAV).</p>
            </div>
            {status}
          </section>
        ) : (
          <>
            <header className="cut-head">
              <div>
                <h1 title={loaded.session.name}>{loaded.session.name}</h1>
                <p>{info.sourceLabel} · {formatTime(duration)} · {sizeLabel(loaded.file.size)}</p>
              </div>
              {picker("Autre fichier", false)}
            </header>
            {statusAt === "top" && (busy || error) ? <div className="cut-top-status">{status}</div> : null}
            {loaded.note ? <p className="cut-note">{loaded.note}</p> : null}

            <section className="cut-card cut-editor" aria-label="Forme d’onde" onPointerDownCapture={() => setHintAt("wave")} onKeyDownCapture={() => setHintAt("wave")}>
              <div className="cut-toolbar">
                <div className="cut-seg" role="group" aria-label="Action sur la forme d’onde">
                  <button type="button" aria-pressed={mode === "cut"} onClick={() => setMode("cut")}>✂ Couper</button>
                  <button type="button" aria-pressed={mode === "seek"} onClick={() => setMode("seek")}>↔ Se déplacer</button>
                </div>
                <div className="cut-zoom" role="group" aria-label="Zoom">
                  <button type="button" className="cut-btn cut-icon" aria-label="Dézoomer" disabled={!zoomed} onClick={() => zoom(0.5)}>−</button>
                  <button type="button" className="cut-btn cut-zoom-level" title="Voir tout l’audio" disabled={!zoomed} onClick={() => setView({ start: 0, span: duration })}>
                    {zoomed ? `×${(duration / view.span).toFixed(duration / view.span < 10 ? 1 : 0).replace(".0", "").replace(".", ",")} · Tout` : "Zoom ×1"}
                  </button>
                  <button type="button" className="cut-btn cut-icon" aria-label="Zoomer" disabled={view.span <= Math.min(MIN_SPAN_MS, duration)} onClick={() => zoom(2)}>+</button>
                </div>
              </div>

              <CutWaveform
                peaks={loaded.session.peaks}
                peaksPerSec={info.peaksPerSec}
                durationMs={duration}
                cuts={cuts}
                pieces={pieces}
                selected={selected}
                timeMs={timeMs}
                view={view}
                mode={mode}
                disabled={locked}
                onView={setView}
                onSeek={seek}
                onAdd={add}
                onMove={move}
                onSelect={select}
                onRemove={remove}
              />

              {zoomed ? (
                <div className="cut-scroll">
                  <button type="button" className="cut-btn cut-icon" aria-label="Reculer la vue" disabled={view.start <= 0} onClick={() => pan(-1)}>‹</button>
                  <input
                    type="range"
                    aria-label="Faire défiler la forme d’onde"
                    min={0}
                    max={Math.round(duration - view.span)}
                    step={Math.max(1, Math.round(view.span / 200))}
                    value={Math.round(view.start)}
                    onChange={(e) => setView(clampView({ ...view, start: Number(e.target.value) }, duration))}
                  />
                  <button type="button" className="cut-btn cut-icon" aria-label="Avancer la vue" disabled={view.start + view.span >= duration - 1} onClick={() => pan(1)}>›</button>
                  <span>{formatTime(view.start, false)} – {formatTime(view.start + view.span, false)}</span>
                </div>
              ) : null}

              <p className="cut-help">
                {mode === "cut"
                  ? "Touchez la forme d’onde pour placer une coupe, faites-la glisser pour l’ajuster. Touchez la règle du haut pour déplacer la lecture."
                  : `Touchez la forme d’onde pour déplacer la lecture${zoomed ? ", faites glisser pour défiler" : ""}. Les repères orange restent déplaçables.`}
              </p>

              <div className="cut-transport">
                <button type="button" className="cut-btn cut-icon" aria-label="Reculer de 5 secondes" onClick={() => jump(timeMs - 5000)}>−5</button>
                <button type="button" className="solid-btn cut-play" onClick={toggle} aria-label={player.playing ? "Pause" : "Lecture"}>
                  {player.loading ? "…" : player.playing ? "❚❚ Pause" : "▶ Lecture"}
                </button>
                <button type="button" className="cut-btn cut-icon" aria-label="Avancer de 5 secondes" onClick={() => jump(timeMs + 5000)}>+5</button>
                <output className="cut-clock" data-testid="cut-clock">{formatTime(timeMs)} <span>/ {formatTime(duration)}</span></output>
                <button type="button" className="cut-btn cut-here" disabled={locked} onClick={() => add(Math.round(timeMs / 10) * 10)}>✂ Couper ici</button>
              </div>
              {player.error ? <p className="cut-warn" role="alert">{player.error}</p> : null}
              {hintAt === "wave" ? warning : null}
            </section>

            <div className="cut-columns">
              <section
                  className="cut-card"
                  aria-labelledby="cut-points"
                  onSubmitCapture={() => setHintAt("forms")}
                  onBlurCapture={(e) => e.target.classList.contains("cut-time") && setHintAt("list")}
                >
                <h2 id="cut-points">Points de coupe</h2>
                <form className="cut-form" onSubmit={submit(cutChosen)}>
                  <label htmlFor="cut-start">Couper un morceau de … à …</label>
                  <div className="cut-range">
                    <input id="cut-start" className="cut-input" aria-label="Début du morceau" placeholder="Début" value={fromText} onChange={(e) => setFromText(e.target.value)} autoComplete="off" spellCheck={false} enterKeyHint="next" data-testid="cut-start" />
                    <input id="cut-end" className="cut-input" aria-label="Fin du morceau" placeholder="Fin" value={toText} onChange={(e) => setToText(e.target.value)} autoComplete="off" spellCheck={false} enterKeyHint="done" data-testid="cut-end" />
                    <button className="cut-btn" disabled={locked || !fromText.trim() || !toText.trim()} data-testid="cut-range">Couper</button>
                  </div>
                </form>
                <form className="cut-form" onSubmit={submit(() => {
                  const v = parseTime(typed);
                  if (v === null) return setHint("Temps illisible. Exemples : 90, 1:30 ou 1:02:03,5.");
                  if (add(v) >= 0) {
                    setTyped("");
                    follow(v);
                  }
                })}>
                  <label htmlFor="cut-at">Ajouter une coupe à</label>
                  <div>
                    <input id="cut-at" className="cut-input" placeholder="1:30" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} enterKeyHint="done" />
                    <button className="cut-btn" disabled={locked || !typed.trim()}>Ajouter</button>
                  </div>
                </form>
                <form className="cut-form" onSubmit={submit(() => replace(splitEqual(duration, Number(parts))))}>
                  <label htmlFor="cut-parts">Diviser en parties égales</label>
                  <div>
                    <input id="cut-parts" className="cut-input" inputMode="numeric" autoComplete="off" value={parts} onChange={(e) => setParts(e.target.value)} />
                    <button className="cut-btn" disabled={locked}>Diviser</button>
                  </div>
                </form>
                <form className="cut-form" onSubmit={submit(() => replace(splitEvery(duration, parseTime(every) ?? NaN)))}>
                  <label htmlFor="cut-every">Couper toutes les … secondes</label>
                  <div>
                    <input id="cut-every" className="cut-input" inputMode="decimal" value={every} onChange={(e) => setEvery(e.target.value)} autoComplete="off" />
                    <button className="cut-btn" disabled={locked}>Appliquer</button>
                  </div>
                </form>
                {hintAt === "forms" ? warning : null}

                {cuts.length ? (
                  <>
                    <Pager page={page} total={cuts.length} what="coupes" onPage={setPageAt} />
                    <ol className="cut-list">
                      {cuts.slice(from, from + LIST_PAGE).map((c, row) => {
                        const i = from + row;
                        return (
                        <li key={i} className={i === selected ? "is-on" : ""} onFocus={() => setSelected(i)}>
                          <button type="button" className="cut-num" aria-label={`Écouter avant la coupe ${i + 1}`} onClick={() => { setSelected(i); jump(c - 2000); }}>{i + 1}</button>
                          <TimeField ms={c} label={`Temps de la coupe ${i + 1}`} disabled={locked} onCommit={(v) => retype(i, v)} />
                          <button type="button" className="cut-btn cut-icon" aria-label={`Coupe ${i + 1} : 0,5 s plus tôt`} disabled={locked} onClick={() => move(i, c - 500)}>−</button>
                          <button type="button" className="cut-btn cut-icon" aria-label={`Coupe ${i + 1} : 0,5 s plus tard`} disabled={locked} onClick={() => move(i, c + 500)}>+</button>
                          <button type="button" className="cut-btn cut-icon cut-del" aria-label={`Supprimer la coupe ${i + 1}`} disabled={locked} onClick={() => remove(i)}>✕</button>
                        </li>
                        );
                      })}
                    </ol>
                    {hintAt === "list" ? warning : null}
                    <button type="button" className="cut-link" disabled={locked} onClick={() => replace({ cuts: [] })}>Effacer toutes les coupes</button>
                  </>
                ) : (
                  <p className="cut-help">Aucune coupe pour l’instant. Les temps s’écrivent 90, 1:30 ou 1:02:03,5.</p>
                )}
                {pieces.length !== 1 || pieces[0]?.startMs !== 0 || pieces[0]?.endMs !== duration ? (
                  <button type="button" className="cut-link" disabled={locked} onClick={() => replace({ cuts: [] })}>Reprendre tout l’audio</button>
                ) : null}
                {undo ? (
                  <button type="button" className="cut-link" disabled={locked} onClick={() => { setPieces(undo); setUndo(null); setSelected(null); }}>Rétablir les coupes précédentes</button>
                ) : null}
              </section>

              <section className="cut-card" aria-labelledby="cut-pieces">
                <h2 id="cut-pieces">{pieces.length} morceau{pieces.length > 1 ? "x" : ""}</h2>
                <div className="cut-options">
                  <label>
                    <span>Format d’export</span>
                    <select className="cut-input" value={format} disabled={locked} onChange={(e) => setFormat(e.target.value as CutFormat)}>
                      {info.keepsOriginal ? <option value="original">Original ({info.originalLabel})</option> : <option value="original">MP3</option>}
                      {info.originalExt !== "mp3" ? <option value="mp3">MP3</option> : null}
                      {info.originalExt !== "wav" ? <option value="wav">WAV</option> : null}
                    </select>
                  </label>
                  <label>
                    <span>Importer dans</span>
                    <select className="cut-input" value={surface} disabled={locked} onChange={(e) => setSurface(e.target.value as ImportSurface)}>
                      <option value="mobile">Téléphone</option>
                      <option value="ipad">iPad</option>
                      <option value="desktop">Ordinateur</option>
                    </select>
                  </label>
                </div>
                {!info.keepsOriginal ? <p className="cut-help">Le format {info.sourceLabel} ne peut pas être conservé : les morceaux sont convertis.</p> : null}
                <div className="cut-all">
                  <button type="button" className="solid-btn" disabled={locked || !pieces.length} onClick={exportAll}>
                    {pieces.length > 1 ? "Tout exporter (.zip)" : pieces.length === 1 && pieces[0]!.startMs === 0 && pieces[0]!.endMs === duration ? "Exporter le fichier" : "Exporter le morceau"}
                  </button>
                  {pieces.length > 1 ? (
                    <button type="button" id="cut-import-all" className="cut-btn" disabled={locked} onClick={importAll}>Importer les {pieces.length} morceaux</button>
                  ) : null}
                  {all ? <a className="cut-link" href={all.url} download={all.name}>Télécharger {all.name} ({sizeLabel(all.size)})</a> : null}
                </div>
                {statusAt === "all" ? status : note ? <p className="cut-note">{note}</p> : null}
                <Pager page={page} total={pieces.length} what="morceaux" onPage={setPageAt} />
                {pieces.length ? (
                <ol className="cut-pieces">
                  {pieces.slice(from, from + LIST_PAGE).map((p) => {
                    const r = ready[`${pieceKey(p, format)}-${p.index}`];
                    return (
                      <li key={`${p.startMs}-${p.endMs}`} data-testid="cut-piece" data-start={p.startMs} data-end={p.endMs}>
                        <div className="cut-piece-top">
                          <button
                            type="button"
                            className="cut-btn cut-icon"
                            aria-label={`Écouter le morceau ${p.index + 1}`}
                            onClick={() => {
                              jump(p.startMs);
                              playerRef.current?.play(p.endMs);
                            }}
                          >▶</button>
                          <div>
                            <strong>Morceau {p.index + 1}</strong>
                            <span>{formatTime(p.startMs)} → {formatTime(p.endMs)} · {formatTime(p.endMs - p.startMs)}</span>
                          </div>
                        </div>
                        <div className="cut-piece-actions">
                          {r ? (
                            <a className="cut-btn is-ready" href={r.url} download={r.name}>✓ Télécharger ({sizeLabel(r.size)})</a>
                          ) : (
                            <button type="button" className="cut-btn" disabled={locked} onClick={() => exportOne(p)}>Exporter</button>
                          )}
                          <button type="button" className="cut-btn" disabled={locked} onClick={() => importOne(p)}>Importer ce morceau</button>
                          <button type="button" className="cut-btn cut-del" disabled={locked} aria-label={`Supprimer le morceau ${p.index + 1}`} data-testid="cut-piece-delete" onClick={() => drop(p.index)}>Supprimer</button>
                        </div>
                        {statusAt === p.index && (busy || error) ? <div className="cut-piece-status">{status}</div> : null}
                      </li>
                    );
                  })}
                </ol>
                ) : (
                  <p className="cut-help">Aucun morceau. Indiquez un début et une fin pour en créer un.</p>
                )}
                <Pager page={page} total={pieces.length} what="morceaux" onPage={setPageAt} />
              </section>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
