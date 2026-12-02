"use client";

import { useEffect, useRef, useState } from "react";
import { formatClock } from "../lib/format";

type Props = {
  busy: boolean;
  onAudio: (blob: Blob, meta: { source: "record" | "upload"; durationMs?: number }) => void;
};

function pickMime(): string | undefined {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  if (typeof MediaRecorder === "undefined") return undefined;
  return candidates.find((c) => MediaRecorder.isTypeSupported(c));
}

export function RecorderPanel({ busy, onAudio }: Props) {
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const mediaRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      mediaRef.current?.stream.getTracks().forEach((t) => t.stop());
    };
  }, []);

  async function startRecording() {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("L’enregistrement n’est pas supporté sur ce navigateur.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickMime();
      const recorder = mime
        ? new MediaRecorder(stream, { mimeType: mime })
        : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        const durationMs = Date.now() - startedAtRef.current;
        const type = recorder.mimeType || "audio/webm";
        const blob = new Blob(chunksRef.current, { type });
        stream.getTracks().forEach((t) => t.stop());
        onAudio(blob, { source: "record", durationMs });
      };
      mediaRef.current = recorder;
      startedAtRef.current = Date.now();
      setElapsed(0);
      timerRef.current = window.setInterval(() => {
        setElapsed(Date.now() - startedAtRef.current);
      }, 200);
      recorder.start(250);
      setRecording(true);
    } catch {
      setError("Micro inaccessible. Autorisez le micro ou importez un fichier.");
    }
  }

  function stopRecording() {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    const rec = mediaRef.current;
    if (rec && rec.state !== "inactive") rec.stop();
    setRecording(false);
  }

  function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    onAudio(file, { source: "upload" });
  }

  return (
    <section className="recorder" aria-label="Enregistrement">
      <div className={`pulse-ring ${recording ? "is-live" : ""}`} aria-hidden>
        <button
          type="button"
          className={`rec-btn ${recording ? "is-live" : ""}`}
          disabled={busy}
          onClick={() => (recording ? stopRecording() : startRecording())}
          aria-pressed={recording}
        >
          <span className="rec-core" />
          <span className="rec-label">
            {recording ? "Arrêter" : "Enregistrer"}
          </span>
        </button>
      </div>

      <p className="rec-timer" aria-live="polite">
        {recording ? formatClock(elapsed) : "Prêt"}
      </p>

      <div className="rec-actions">
        <button
          type="button"
          className="ghost-btn"
          disabled={busy || recording}
          onClick={() => fileRef.current?.click()}
        >
          Importer un audio
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="audio/*,.webm,.mp3,.m4a,.wav,.ogg"
          hidden
          onChange={onFileChange}
        />
      </div>

      {error ? <p className="form-error">{error}</p> : null}
    </section>
  );
}
