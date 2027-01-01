"use client";

import { useState } from "react";
import { decodeFileToWav, isWavFile } from "../lib/seance-audio-client";

type SeanceDraft = { start: string; end: string };

type SplitPiece = {
  name: string;
  fileName: string;
  bytes: number;
  sha256: string;
  start?: number;
  end?: number;
};

type SplitResult = {
  id: string;
  original: SplitPiece & { unchanged: boolean };
  seances: SplitPiece[];
};

function parseSeconds(value: string): number | null {
  const trimmed = value.trim().replace(",", ".");
  if (!trimmed) return null;
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric)) return numeric;
  const parts = trimmed.split(":").map((part) => Number(part));
  if (parts.some((part) => !Number.isFinite(part))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

export function SeanceAudioPanel() {
  const [file, setFile] = useState<File | null>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [seances, setSeances] = useState<SeanceDraft[]>([{ start: "0", end: "" }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [split, setSplit] = useState<SplitResult | null>(null);

  async function onPick(next: File) {
    setError(null);
    setSplit(null);
    setFile(next);
    const context = new AudioContext();
    try {
      const decoded = await context.decodeAudioData(await next.arrayBuffer());
      const seconds = decoded.duration;
      if (Number.isFinite(seconds) && seconds > 0) {
        setDuration(seconds);
        setSeances([{ start: "0", end: seconds.toFixed(2) }]);
      } else {
        setDuration(null);
      }
    } catch {
      setDuration(null);
    } finally {
      await context.close();
    }
  }

  async function onSplit() {
    if (!file) {
      setError("Choisissez d’abord l’enregistrement.");
      return;
    }
    const ranges = seances.map((row, index) => {
      const start = parseSeconds(row.start);
      const end = parseSeconds(row.end);
      if (start == null || end == null) {
        throw new Error(`La séance ${index + 1} a des bornes invalides.`);
      }
      return { start, end };
    });
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.set("file", file);
      form.set("seances", JSON.stringify(ranges));
      if (!isWavFile(file)) {
        const wav = await decodeFileToWav(file);
        form.set("decodedWav", new File([wav], "decode.wav", { type: "audio/wav" }));
      }
      const res = await fetch("/api/seances", { method: "POST", body: form });
      const body = (await res.json()) as { error?: string; split?: SplitResult };
      if (!res.ok || !body.split) {
        setError(body.error || "Le découpage par séance a échoué.");
        return;
      }
      setSplit(body.split);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Le découpage par séance a échoué.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="seance-panel" data-testid="murmure-audio-seance">
      <p className="lede">
        Découpage par séance, sans diarisation de tout l’enregistrement.
        L’original reste intact. Chaque séance reçoit une copie.
      </p>
      <label className="seance-file">
        Enregistrement
        <input
          data-testid="murmure-audio-file"
          type="file"
          accept="audio/*,.wav,.mp3,.m4a,.ogg,.webm,.flac"
          onChange={(event) => {
            const next = event.target.files?.[0];
            if (next) void onPick(next);
          }}
        />
      </label>
      {file ? (
        <p className="status-line" data-testid="murmure-audio-original-name">
          Original : {file.name}
          {duration != null ? ` · ${duration.toFixed(2)} s` : ""}
        </p>
      ) : null}
      <div className="seance-rows">
        {seances.map((row, index) => (
          <div key={index} className="seance-row">
            <p>Séance {index + 1}</p>
            <input
              aria-label={`Début séance ${index + 1}`}
              data-testid={`murmure-seance-start-${index + 1}`}
              value={row.start}
              onChange={(event) => {
                const next = seances.slice();
                next[index] = { ...row, start: event.target.value };
                setSeances(next);
              }}
              placeholder="Début (s)"
            />
            <input
              aria-label={`Fin séance ${index + 1}`}
              data-testid={`murmure-seance-end-${index + 1}`}
              value={row.end}
              onChange={(event) => {
                const next = seances.slice();
                next[index] = { ...row, end: event.target.value };
                setSeances(next);
              }}
              placeholder="Fin (s)"
            />
            <button
              type="button"
              className="ghost-btn"
              disabled={seances.length === 1}
              onClick={() => setSeances(seances.filter((_, item) => item !== index))}
            >
              Retirer
            </button>
          </div>
        ))}
        <button
          type="button"
          className="ghost-btn"
          data-testid="murmure-add-seance"
          onClick={() =>
            setSeances([
              ...seances,
              {
                start: seances[seances.length - 1]?.end || "0",
                end: duration != null ? duration.toFixed(2) : "",
              },
            ])
          }
        >
          Ajouter une séance
        </button>
      </div>
      <button
        type="button"
        className="solid-btn"
        data-testid="murmure-split-seances"
        disabled={busy || !file}
        onClick={() => {
          try {
            void onSplit();
          } catch (caught) {
            setError(caught instanceof Error ? caught.message : "Bornes invalides.");
          }
        }}
      >
        {busy ? "Découpage…" : "Découper par séance"}
      </button>
      {error ? (
        <p className="status-line" data-testid="murmure-audio-error">
          {error}
        </p>
      ) : null}
      {split ? (
        <div className="seance-result" data-testid="murmure-audio-split-result">
          <p data-testid="murmure-audio-original-kept">
            Original conservé, inchangé ({split.original.fileName}, {split.original.bytes} octets).
          </p>
          <p>
            <a
              className="sister-link"
              href={`/api/seances?id=${split.id}&piece=original`}
              data-testid="murmure-audio-original-download"
            >
              Télécharger l’original
            </a>
          </p>
          <ul>
            {split.seances.map((piece) => (
              <li key={piece.name} data-testid={`murmure-audio-${piece.name}`}>
                <a
                  className="sister-link"
                  href={`/api/seances?id=${split.id}&piece=${piece.name}`}
                >
                  {piece.fileName}
                </a>
                {piece.start != null && piece.end != null
                  ? ` · ${piece.start}–${piece.end} s`
                  : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
