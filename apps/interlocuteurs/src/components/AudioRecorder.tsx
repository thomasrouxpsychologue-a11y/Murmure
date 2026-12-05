"use client";

import { useEffect, useRef, useState } from "react";

type Props = {
  disabled?: boolean;
  onRecorded: (file: File) => void;
};

function pickMime(): string {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  for (const c of candidates) {
    if (
      typeof MediaRecorder !== "undefined" &&
      MediaRecorder.isTypeSupported(c)
    ) {
      return c;
    }
  }
  return "";
}

function extForMime(mime: string): string {
  if (mime.includes("mp4")) return "m4a";
  if (mime.includes("ogg")) return "ogg";
  return "webm";
}

/**
 * Mobile-first mic capture → File for the shared diarize pipeline.
 */
export function AudioRecorder({ disabled, onRecorded }: Props) {
  const [supported, setSupported] = useState(false);
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const mediaRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const tickRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);

  useEffect(() => {
    setSupported(
      typeof window !== "undefined" &&
        typeof navigator !== "undefined" &&
        !!navigator.mediaDevices?.getUserMedia &&
        typeof MediaRecorder !== "undefined",
    );
    return () => {
      stopTracks();
      if (tickRef.current != null) window.clearInterval(tickRef.current);
    };
  }, []);

  function stopTracks() {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }

  async function start() {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          channelCount: 1,
        },
      });
      streamRef.current = stream;
      const mime = pickMime();
      const recorder = mime
        ? new MediaRecorder(stream, { mimeType: mime })
        : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size) chunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        const type = recorder.mimeType || mime || "audio/webm";
        const blob = new Blob(chunksRef.current, { type });
        stopTracks();
        const name = `enregistrement_${new Date()
          .toISOString()
          .replace(/[:.]/g, "-")}.${extForMime(type)}`;
        onRecorded(new File([blob], name, { type }));
      };
      mediaRef.current = recorder;
      recorder.start(1000);
      startedAtRef.current = Date.now();
      setElapsed(0);
      setRecording(true);
      tickRef.current = window.setInterval(() => {
        setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000));
      }, 250);
    } catch (err) {
      stopTracks();
      setError(
        err instanceof Error
          ? `Micro inaccessible : ${err.message}`
          : "Micro inaccessible.",
      );
    }
  }

  function stop() {
    if (tickRef.current != null) {
      window.clearInterval(tickRef.current);
      tickRef.current = null;
    }
    const rec = mediaRef.current;
    if (rec && rec.state !== "inactive") {
      rec.stop();
    }
    setRecording(false);
  }

  if (!supported) {
    return (
      <p className="status-line">
        Enregistrement micro non supporté sur cet appareil — utilisez
        l’import fichier.
      </p>
    );
  }

  const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
  const ss = String(elapsed % 60).padStart(2, "0");

  return (
    <div className="recorder">
      <button
        type="button"
        className={`record-btn${recording ? " is-live" : ""}`}
        disabled={disabled}
        onClick={() => (recording ? stop() : void start())}
        aria-pressed={recording}
      >
        <span className="record-dot" aria-hidden />
        {recording ? `Stop · ${mm}:${ss}` : "Enregistrer"}
      </button>
      {error ? (
        <p className="status-line" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
