# Precision diarization sidecar — Plaud / clinical (primary)

pyannote + faster-whisper **large-v3**, tuned for **Plaud Note MP3/WAV** mono interview audio.

## Auth (required)

`GET /health` and `POST /diarize` require the shared secret `DIARIZE_PRECISION_TOKEN`:

- Header `Authorization: Bearer <token>`, or
- Header `X-Diarize-Token: <token>`

Optional desktop setup: `/desktop` shows the pyannote path immediately. The Next
app calls this sidecar when both `DIARIZE_PRECISION_URL` and
`DIARIZE_PRECISION_TOKEN` are set (same token). Until then, OpenAI remains the
fallback. This folder is **not** included in the published app package.
Phone (`/mobile`) stays OpenAI-only with no sidecar UI.

## Requirements

| Need | Detail |
|------|--------|
| `HF_TOKEN` | Accept gated `pyannote/speaker-diarization-3.1` + `pyannote/segmentation-3.0` |
| `DIARIZE_PRECISION_TOKEN` | Shared secret with the Next app (required) |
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

cd services/interlocuteurs-precision-sidecar
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

export HF_TOKEN=hf_...
export DIARIZE_PRECISION_TOKEN='generate-a-long-random-secret'
export WHISPER_MODEL=large-v3
export DIARIZE_DEVICE=auto
export DIARIZE_PROFILE=plaud
# Thérapeute / patient :
# export DIARIZE_NUM_SPEAKERS=2
# Bind loopback by default (public exposure only via tunnel + token)
uvicorn server:app --host 127.0.0.1 --port 8090
```

Docker GPU (host port **loopback only**):

```bash
export HF_TOKEN=hf_...
export DIARIZE_PRECISION_TOKEN='generate-a-long-random-secret'
docker compose up
```

CORS is **off** by default (server-to-server). To allow specific browser origins only:

```bash
export DIARIZE_CORS_ORIGINS=https://interlocuteurs.apps.grok.bot
```

## Test a Plaud file

```bash
TOKEN="$DIARIZE_PRECISION_TOKEN"
curl -sS http://127.0.0.1:8090/health \
  -H "Authorization: Bearer $TOKEN"

curl -sS -X POST http://127.0.0.1:8090/diarize \
  -H "Authorization: Bearer $TOKEN" \
  -F "audio=@/chemin/export-plaud.wav;type=audio/wav" | jq '.method, (.segments|length), .detail'
```

Same for `.mp3`. Expect `method: pyannote-whisperx` and `mono16k=1` in `detail`.

## Env

| Variable | Default | Role |
|----------|---------|------|
| `HF_TOKEN` | — | pyannote gated |
| `DIARIZE_PRECISION_TOKEN` | — | **required** shared secret |
| `WHISPER_MODEL` | `large-v3` | ASR |
| `DIARIZE_DEVICE` | `auto` | cuda / cpu |
| `DIARIZE_PROFILE` | `plaud` | clinical VAD / beam |
| `DIARIZE_MIN_SPEAKERS` | `1` | pyannote bound |
| `DIARIZE_MAX_SPEAKERS` | `4` | pyannote bound |
| `DIARIZE_NUM_SPEAKERS` | unset | fixed count (overrides min/max) |
| `DIARIZE_CORS_ORIGINS` | empty | optional comma-separated origins |
| `HOST` | `127.0.0.1` | bind (Docker compose uses loopback host publish) |
