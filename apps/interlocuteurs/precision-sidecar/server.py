#!/usr/bin/env python3
"""
Interlocuteurs precision diarization sidecar.

Pipeline (WhisperX-style):
  1) pyannote/speaker-diarization-3.1 → who speaks when (incl. overlaps)
  2) faster-whisper → transcript with word timestamps
  3) assign words to speaker intervals → short turns preserved

Env:
  HF_TOKEN              Hugging Face token (required for pyannote models)
  WHISPER_MODEL         default: large-v3 (use medium / small on CPU)
  DIARIZE_DEVICE        cuda | cpu | auto (default auto)
  HOST / PORT           bind address (default 127.0.0.1:8090)
  ALLOW_HEURISTIC_FALLBACK  if 1, serve a coarse VAD+energy fallback without models

Returns JSON:
  { "method": "pyannote-whisperx", "segments": [ {speaker, text, start, end, confidence} ] }
"""

from __future__ import annotations

import os
import tempfile
import traceback
from typing import Any

import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

app = FastAPI(title="Interlocuteurs precision diarization", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

_pipeline = None
_whisper = None
_device = None


def _pick_device() -> str:
    pref = (os.environ.get("DIARIZE_DEVICE") or "auto").strip().lower()
    if pref in ("cpu", "cuda"):
        return pref
    try:
        import torch

        return "cuda" if torch.cuda.is_available() else "cpu"
    except Exception:
        return "cpu"


def _load_pipeline():
    global _pipeline, _device
    if _pipeline is not None:
        return _pipeline
    token = (os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_TOKEN") or "").strip()
    if not token:
        raise RuntimeError(
            "HF_TOKEN manquant — acceptez les conditions pyannote sur Hugging Face "
            "puis exportez HF_TOKEN."
        )
    from pyannote.audio import Pipeline
    import torch

    _device = _pick_device()
    _pipeline = Pipeline.from_pretrained(
        "pyannote/speaker-diarization-3.1",
        use_auth_token=token,
    )
    if _device == "cuda":
        _pipeline.to(torch.device("cuda"))
    return _pipeline


def _load_whisper():
    global _whisper, _device
    if _whisper is not None:
        return _whisper
    from faster_whisper import WhisperModel

    _device = _device or _pick_device()
    model_name = (os.environ.get("WHISPER_MODEL") or "large-v3").strip()
    compute = "float16" if _device == "cuda" else "int8"
    _whisper = WhisperModel(model_name, device=_device, compute_type=compute)
    return _whisper


def _write_temp_audio(data: bytes, suffix: str) -> str:
    fd, path = tempfile.mkstemp(suffix=suffix or ".wav")
    os.close(fd)
    with open(path, "wb") as f:
        f.write(data)
    return path


def _diarize_annotation(path: str):
    pipeline = _load_pipeline()
    return pipeline(path)


def _transcribe_words(path: str) -> list[dict[str, Any]]:
    model = _load_whisper()
    segments, _info = model.transcribe(
        path,
        language="fr",
        word_timestamps=True,
        vad_filter=True,
        beam_size=5,
    )
    words: list[dict[str, Any]] = []
    for seg in segments:
        conf = None
        if seg.avg_logprob is not None:
            conf = float(min(1.0, max(0.0, 1.0 + seg.avg_logprob / 2.0)))
        if not seg.words:
            text = (seg.text or "").strip()
            if text:
                words.append(
                    {
                        "start": float(seg.start or 0.0),
                        "end": float(seg.end or seg.start or 0.0),
                        "word": text,
                        "confidence": conf,
                    }
                )
            continue
        for w in seg.words:
            token = (w.word or "").strip()
            if not token:
                continue
            words.append(
                {
                    "start": float(w.start if w.start is not None else seg.start or 0.0),
                    "end": float(w.end if w.end is not None else seg.end or 0.0),
                    "word": token,
                    "confidence": float(w.probability)
                    if w.probability is not None
                    else conf,
                }
            )
    return words


def _speaker_at(annotation, t: float) -> str | None:
    """Return speaker label at time t; prefer active speaker, else first overlapping."""
    hits = []
    for turn, _, speaker in annotation.itertracks(yield_label=True):
        if turn.start <= t < turn.end:
            hits.append(speaker)
    if not hits:
        # nearest within 250ms
        best = None
        best_d = 0.25
        for turn, _, speaker in annotation.itertracks(yield_label=True):
            if t < turn.start:
                d = turn.start - t
            elif t >= turn.end:
                d = t - turn.end
            else:
                d = 0.0
            if d < best_d:
                best_d = d
                best = speaker
        return best
    return hits[0]


def _align_words_to_speakers(
    annotation, words: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Group consecutive same-speaker words; keep short turns; flag overlaps via conf."""
    if not words:
        return []

    # Precompute overlap regions (multiple speakers active).
    overlap_times: list[tuple[float, float]] = []
    tracks = list(annotation.itertracks(yield_label=True))
    for i, (a, _, sa) in enumerate(tracks):
        for b, _, sb in tracks[i + 1 :]:
            if sa == sb:
                continue
            start = max(a.start, b.start)
            end = min(a.end, b.end)
            if end > start:
                overlap_times.append((start, end))

    def in_overlap(t0: float, t1: float) -> bool:
        for o0, o1 in overlap_times:
            if t0 < o1 and o0 < t1:
                return True
        return False

    raw_segs: list[dict[str, Any]] = []
    cur_spk: str | None = None
    cur_words: list[str] = []
    cur_start = 0.0
    cur_end = 0.0
    confs: list[float] = []

    def flush():
        nonlocal cur_spk, cur_words, cur_start, cur_end, confs
        if cur_spk is None or not cur_words:
            cur_words, confs = [], []
            return
        text = " ".join(cur_words).replace(" '", "'").strip()
        # light cleanup of whisper spacing
        text = " ".join(text.split())
        if not text:
            cur_words, confs = [], []
            return
        seg = {
            "speaker": str(cur_spk),
            "text": text,
            "start": float(cur_start),
            "end": float(max(cur_end, cur_start + 0.05)),
        }
        if confs:
            seg["confidence"] = float(sum(confs) / len(confs))
        if in_overlap(seg["start"], seg["end"]):
            # Soft cue for the UI (also recomputed client-side).
            seg["overlap"] = True
        raw_segs.append(seg)
        cur_words, confs = [], []

    for w in words:
        mid = (w["start"] + w["end"]) / 2.0
        spk = _speaker_at(annotation, mid) or "SPEAKER_00"
        if cur_spk is None:
            cur_spk = spk
            cur_start = w["start"]
            cur_end = w["end"]
            cur_words = [w["word"]]
            if w.get("confidence") is not None:
                confs.append(float(w["confidence"]))
            continue
        if spk != cur_spk:
            flush()
            cur_spk = spk
            cur_start = w["start"]
            cur_end = w["end"]
            cur_words = [w["word"]]
            confs = []
            if w.get("confidence") is not None:
                confs.append(float(w["confidence"]))
        else:
            cur_words.append(w["word"])
            cur_end = w["end"]
            if w.get("confidence") is not None:
                confs.append(float(w["confidence"]))
    flush()
    return raw_segs


def _heuristic_diarize(path: str) -> list[dict[str, Any]]:
    """
    Coarse fallback without pyannote: energy VAD + 2-cluster spectral proxy.
    Not clinical-grade — only for smoke tests when ALLOW_HEURISTIC_FALLBACK=1.
    """
    import soundfile as sf

    audio, sr = sf.read(path, always_2d=False)
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    audio = audio.astype(np.float32)
    frame = max(1, int(0.025 * sr))
    hop = max(1, int(0.010 * sr))
    energies = []
    times = []
    for i in range(0, max(1, len(audio) - frame), hop):
        chunk = audio[i : i + frame]
        energies.append(float(np.sqrt(np.mean(chunk**2) + 1e-12)))
        times.append(i / sr)
    if not energies:
        return []
    thr = float(np.percentile(energies, 35))
    # Transcribe if whisper available; else placeholder text.
    words: list[dict[str, Any]] = []
    try:
        words = _transcribe_words(path)
    except Exception:
        words = []

    # Alternate speakers on silence gaps > 0.6s among voiced frames.
    voiced = [e > thr for e in energies]
    regions: list[tuple[float, float]] = []
    start = None
    for t, v in zip(times, voiced):
        if v and start is None:
            start = t
        if not v and start is not None:
            regions.append((start, t))
            start = None
    if start is not None:
        regions.append((start, times[-1] + hop / sr))

    # Assign alternating speakers across regions separated by long gaps.
    speaker_regions: list[tuple[float, float, str]] = []
    spk = 0
    prev_end = None
    for a, b in regions:
        if prev_end is not None and a - prev_end > 0.6:
            spk = 1 - spk
        speaker_regions.append((a, b, f"SPEAKER_{spk:02d}"))
        prev_end = b

    def spk_at(t: float) -> str:
        for a, b, s in speaker_regions:
            if a <= t <= b:
                return s
        return "SPEAKER_00"

    if not words:
        segs = []
        for a, b, s in speaker_regions:
            segs.append(
                {
                    "speaker": s,
                    "text": "(segment détecté — installez faster-whisper pour le texte)",
                    "start": a,
                    "end": max(b, a + 0.05),
                    "confidence": 0.2,
                }
            )
        return segs

    # Reuse aligner with a fake annotation-like object.
    class _Turn:
        def __init__(self, start: float, end: float):
            self.start = start
            self.end = end

    class _Ann:
        def itertracks(self, yield_label=True):
            for a, b, s in speaker_regions:
                yield _Turn(a, b), None, s

    return _align_words_to_speakers(_Ann(), words)


def run_precision_pipeline(path: str) -> dict[str, Any]:
    try:
        annotation = _diarize_annotation(path)
        words = _transcribe_words(path)
        segments = _align_words_to_speakers(annotation, words)
        return {
            "method": "pyannote-whisperx",
            "segments": segments,
            "detail": f"device={_device or _pick_device()}",
        }
    except Exception as primary_err:
        allow = os.environ.get("ALLOW_HEURISTIC_FALLBACK", "").strip() in (
            "1",
            "true",
            "yes",
        )
        if not allow:
            raise primary_err
        segments = _heuristic_diarize(path)
        return {
            "method": "heuristic-fallback",
            "segments": segments,
            "detail": f"fallback after: {primary_err}",
        }


@app.get("/health")
def health():
    return {
        "ok": True,
        "device": _pick_device(),
        "hf_token": bool(
            (os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_TOKEN") or "").strip()
        ),
        "heuristic_fallback": os.environ.get("ALLOW_HEURISTIC_FALLBACK", "").strip()
        in ("1", "true", "yes"),
    }


@app.post("/diarize")
async def diarize(audio: UploadFile = File(...)):
    raw = await audio.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Fichier audio vide.")
    name = audio.filename or "audio.wav"
    suffix = os.path.splitext(name)[1] or ".wav"
    path = _write_temp_audio(raw, suffix)
    try:
        try:
            out = run_precision_pipeline(path)
        except Exception as err:
            traceback.print_exc()
            raise HTTPException(
                status_code=502,
                detail=f"Échec pipeline précision: {err}",
            ) from err
        if not out.get("segments"):
            raise HTTPException(status_code=502, detail="Aucun segment détecté.")
        return out
    finally:
        try:
            os.remove(path)
        except OSError:
            pass


def main():
    import uvicorn

    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8090"))
    uvicorn.run("server:app", host=host, port=port, reload=False)


if __name__ == "__main__":
    main()
