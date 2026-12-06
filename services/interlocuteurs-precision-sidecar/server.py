#!/usr/bin/env python3
"""
Interlocuteurs precision diarization sidecar.

Pipeline (WhisperX-style):
  1) pyannote/speaker-diarization-3.1 → who speaks when (incl. overlaps)
  2) faster-whisper → transcript with word timestamps
  3) assign words to speaker intervals → short turns preserved

Env:
  HF_TOKEN              Hugging Face token (required for pyannote models)
  DIARIZE_PRECISION_TOKEN  shared secret (required) — Bearer / X-Diarize-Token
  WHISPER_MODEL         default: large-v3 (use medium / small on CPU)
  DIARIZE_DEVICE        cuda | cpu | auto (default auto)
  DIARIZE_PROFILE       plaud (default) | generic — clinical mono tuning
  DIARIZE_MIN_SPEAKERS  default 1
  DIARIZE_MAX_SPEAKERS  default 4 (dyad + occasional 3rd)
  DIARIZE_NUM_SPEAKERS  optional fixed count (e.g. 2 for thérapeute/patient)
  DIARIZE_CORS_ORIGINS  comma-separated browser origins (default: none — server-to-server only)
  HOST / PORT           bind address (default 127.0.0.1:8090)
  ALLOW_HEURISTIC_FALLBACK  if 1, serve a coarse VAD+energy fallback without models

Plaud exports (MP3/WAV) are remuxed to mono 16 kHz PCM via ffmpeg before inference.

Returns JSON:
  { "method": "pyannote-whisperx", "segments": [ {speaker, text, start, end, confidence} ] }
"""

from __future__ import annotations

import os
import secrets as secrets_mod
import shutil
import subprocess
import tempfile
import traceback
from typing import Any

import numpy as np
from fastapi import Depends, FastAPI, File, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

app = FastAPI(title="Interlocuteurs precision diarization", version="1.2.0")

_cors_origins = [
    o.strip()
    for o in (os.environ.get("DIARIZE_CORS_ORIGINS") or "").split(",")
    if o.strip()
]
if _cors_origins:
    # Browser callers are optional; the Next app calls this sidecar server-side.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_cors_origins,
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization", "X-Diarize-Token", "Content-Type"],
    )


def _expected_token() -> str:
    return (os.environ.get("DIARIZE_PRECISION_TOKEN") or "").strip()


def require_precision_token(
    authorization: str | None = Header(default=None),
    x_diarize_token: str | None = Header(default=None, alias="X-Diarize-Token"),
) -> None:
    """Reject unauthenticated /health and /diarize (shared secret with the Next app)."""
    expected = _expected_token()
    if not expected:
        raise HTTPException(
            status_code=503,
            detail="DIARIZE_PRECISION_TOKEN non configuré sur le sidecar.",
        )
    provided = ""
    if authorization and authorization.lower().startswith("bearer "):
        provided = authorization[7:].strip()
    elif x_diarize_token:
        provided = x_diarize_token.strip()
    if not provided or not secrets_mod.compare_digest(provided, expected):
        raise HTTPException(status_code=401, detail="Unauthorized")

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


def _profile() -> str:
    return (os.environ.get("DIARIZE_PROFILE") or "plaud").strip().lower()


def _ffmpeg_bin() -> str | None:
    return shutil.which("ffmpeg")


def _normalize_plaud_mono16k(src_path: str) -> str:
    """
    Remux/resample Plaud MP3/WAV (and quirks) → mono 16 kHz PCM WAV.
    Required for stable pyannote + Whisper on clinical mono recordings.
    """
    ffmpeg = _ffmpeg_bin()
    if not ffmpeg:
        raise RuntimeError(
            "ffmpeg absent — installez ffmpeg pour normaliser les exports Plaud "
            "(MP3/WAV → mono 16 kHz). Ex. apt install ffmpeg"
        )
    fd, out_path = tempfile.mkstemp(suffix=".wav")
    os.close(fd)
    # -ac 1 mono · -ar 16000 · PCM s16le · mild highpass for room rumble
    cmd = [
        ffmpeg,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        src_path,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        "-af",
        "highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11",
        out_path,
    ]
    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as err:
        try:
            os.remove(out_path)
        except OSError:
            pass
        detail = (err.stderr or err.stdout or str(err)).strip()[:400]
        raise RuntimeError(
            "ffmpeg n’a pas pu lire/convertir ce fichier. "
            "Réexportez en MP3 ou WAV PCM depuis Plaud, ou remuxez manuellement. "
            f"Détail: {detail}"
        ) from err
    if not os.path.getsize(out_path):
        raise RuntimeError("ffmpeg a produit un WAV vide — fichier Plaud illisible.")
    return out_path


def _speaker_bounds() -> dict[str, int]:
    """Interview / clinical defaults: 1–4 speakers; optional fixed count."""
    out: dict[str, int] = {}
    num = (os.environ.get("DIARIZE_NUM_SPEAKERS") or "").strip()
    if num.isdigit() and int(num) >= 1:
        out["num_speakers"] = int(num)
        return out
    mn = (os.environ.get("DIARIZE_MIN_SPEAKERS") or "1").strip()
    mx = (os.environ.get("DIARIZE_MAX_SPEAKERS") or "4").strip()
    if mn.isdigit():
        out["min_speakers"] = max(1, int(mn))
    if mx.isdigit():
        out["max_speakers"] = max(out.get("min_speakers", 1), int(mx))
    return out


def _diarize_annotation(path: str):
    pipeline = _load_pipeline()
    kwargs = _speaker_bounds()
    # Plaud clinical mono: slightly more sensitive clustering for quiet speakers
    # is handled via speaker count bounds + normalized loudness; pyannote 3.1
    # accepts min/max/num_speakers on call.
    return pipeline(path, **kwargs)


def _transcribe_words(path: str) -> list[dict[str, Any]]:
    model = _load_whisper()
    plaud = _profile() == "plaud"
    # Quiet speakers / short turns (therapy, interview): more sensitive VAD,
    # higher beam, no temperature sampling.
    vad_parameters = (
        {
            "threshold": 0.35,
            "min_silence_duration_ms": 280,
            "speech_pad_ms": 240,
            "min_speech_duration_ms": 120,
        }
        if plaud
        else None
    )
    segments, _info = model.transcribe(
        path,
        language="fr",
        word_timestamps=True,
        vad_filter=True,
        vad_parameters=vad_parameters,
        beam_size=8 if plaud else 5,
        best_of=5 if plaud else 3,
        temperature=0.0,
        condition_on_previous_text=True,
        # Reduce hallucinations on long quiet stretches
        no_speech_threshold=0.5 if plaud else 0.6,
        compression_ratio_threshold=2.4,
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
    norm_path: str | None = None
    try:
        # Always normalize Plaud/clinical audio to mono 16 kHz PCM.
        norm_path = _normalize_plaud_mono16k(path)
        work = norm_path
        annotation = _diarize_annotation(work)
        words = _transcribe_words(work)
        segments = _align_words_to_speakers(annotation, words)
        bounds = _speaker_bounds()
        return {
            "method": "pyannote-whisperx",
            "segments": segments,
            "detail": (
                f"device={_device or _pick_device()};profile={_profile()};"
                f"mono16k=1;bounds={bounds}"
            ),
        }
    except Exception as primary_err:
        allow = os.environ.get("ALLOW_HEURISTIC_FALLBACK", "").strip() in (
            "1",
            "true",
            "yes",
        )
        if not allow:
            raise primary_err
        work = norm_path or path
        segments = _heuristic_diarize(work)
        return {
            "method": "heuristic-fallback",
            "segments": segments,
            "detail": f"fallback after: {primary_err}",
        }
    finally:
        if norm_path:
            try:
                os.remove(norm_path)
            except OSError:
                pass


@app.get("/health", dependencies=[Depends(require_precision_token)])
def health():
    return {
        "ok": True,
        "device": _pick_device(),
        "profile": _profile(),
        "ffmpeg": bool(_ffmpeg_bin()),
        "whisper_model": (os.environ.get("WHISPER_MODEL") or "large-v3").strip(),
        "hf_token": bool(
            (os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_TOKEN") or "").strip()
        ),
        "auth": True,
        "speaker_bounds": _speaker_bounds(),
        "heuristic_fallback": os.environ.get("ALLOW_HEURISTIC_FALLBACK", "").strip()
        in ("1", "true", "yes"),
    }


@app.post("/diarize", dependencies=[Depends(require_precision_token)])
async def diarize(audio: UploadFile = File(...)):
    raw = await audio.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Fichier audio vide.")
    name = audio.filename or "audio.wav"
    # Plaud quirk: .wave → .wav; missing ext → sniff
    lower = name.lower()
    if lower.endswith(".wave"):
        suffix = ".wav"
    elif "." in os.path.basename(name):
        suffix = os.path.splitext(name)[1]
    elif len(raw) >= 12 and raw[0:4] == b"RIFF" and raw[8:12] == b"WAVE":
        suffix = ".wav"
    elif len(raw) >= 3 and (
        raw[0:3] == b"ID3" or (raw[0] == 0xFF and (raw[1] & 0xE0) == 0xE0)
    ):
        suffix = ".mp3"
    else:
        suffix = ".wav"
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
