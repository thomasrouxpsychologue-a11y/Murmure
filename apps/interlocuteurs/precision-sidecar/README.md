# Precision diarization sidecar — Plaud / clinical (primary)

pyannote + faster-whisper **large-v3**, tuned for **Plaud Note MP3/WAV** mono interview audio.

## Requirements

| Need | Detail |
|------|--------|
| `HF_TOKEN` | Accept gated `pyannote/speaker-diarization-3.1` + `pyannote/segmentation-3.0` |
| **ffmpeg** | Required — remux/normalize Plaud MP3/WAV → mono 16 kHz PCM |
| GPU | **Strongly recommended** (CUDA) |
| Disk / RAM | ~5–10 Go models ; ≥8 Go RAM libre |

## Plaud profile (default)

`DIARIZE_PROFILE=plaud` enables:

1. **ffmpeg** normalize: mono, 16 kHz, PCM s16le, mild highpass + loudnorm (quiet speakers)
2. **pyannote** with `min_speakers=1` / `max_speakers=4` (or fixed `DIARIZE_NUM_SPEAKERS=2` for dyade)
3. **Whisper large-v3** with sensitive VAD, beam 8, temperature 0 — short turns preserved

## Setup

```bash
# system
sudo apt-get install -y ffmpeg   # or brew install ffmpeg

cd apps/interlocuteurs/precision-sidecar
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

export HF_TOKEN=hf_...
export WHISPER_MODEL=large-v3
export DIARIZE_DEVICE=auto
export DIARIZE_PROFILE=plaud
# Thérapeute / patient :
# export DIARIZE_NUM_SPEAKERS=2
uvicorn server:app --host 127.0.0.1 --port 8090
```

Docker GPU:

```bash
export HF_TOKEN=hf_...
docker compose up
```

## Test a Plaud file

```bash
curl -sS -X POST http://127.0.0.1:8090/diarize \
  -F "audio=@/chemin/export-plaud.wav;type=audio/wav" | jq '.method, (.segments|length), .detail'
```

Same for `.mp3`. Expect `method: pyannote-whisperx` and `mono16k=1` in `detail`.

## Env

| Variable | Default | Role |
|----------|---------|------|
| `HF_TOKEN` | — | pyannote gated |
| `WHISPER_MODEL` | `large-v3` | ASR |
| `DIARIZE_DEVICE` | `auto` | cuda / cpu |
| `DIARIZE_PROFILE` | `plaud` | clinical VAD / beam |
| `DIARIZE_MIN_SPEAKERS` | `1` | pyannote bound |
| `DIARIZE_MAX_SPEAKERS` | `4` | pyannote bound |
| `DIARIZE_NUM_SPEAKERS` | unset | fixed count (overrides min/max) |
