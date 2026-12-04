# Precision diarization sidecar (pyannote + Whisper)

Local HTTP service used by Interlocuteurs when `DIARIZE_PRECISION_URL` is set.

## Pipeline

1. **pyannote/speaker-diarization-3.1** — who speaks when (overlap-aware)
2. **faster-whisper** — French ASR with word timestamps
3. **Alignment** — words assigned to speaker intervals (WhisperX-style)

Precision priority: overlaps kept, short turns not swallowed, per-segment confidence when available.

## Tradeoffs

| Mode | Needs | Accuracy | Where it runs |
|------|-------|----------|---------------|
| **OpenAI** `gpt-4o-transcribe-diarize` | `OPENAI_API_KEY` | Strong for interviews; hosted | Cursor publish / cloud |
| **This sidecar** | GPU recommended, `HF_TOKEN`, ~5–10 Go models | Best for clinical / overlap-heavy audio | Your machine |
| Heuristic fallback | `ALLOW_HEURISTIC_FALLBACK=1` | Smoke-test only | Dev without models |

pyannote models are gated: accept the user conditions on Hugging Face for
`pyannote/speaker-diarization-3.1` and `pyannote/segmentation-3.0`, then create an access token.

## Setup

```bash
cd apps/interlocuteurs/precision-sidecar
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

export HF_TOKEN=hf_...
export WHISPER_MODEL=large-v3   # or medium / small on CPU
export DIARIZE_DEVICE=auto      # cuda | cpu | auto
uvicorn server:app --host 127.0.0.1 --port 8090
```

Point the Next app at it:

```bash
export DIARIZE_PRECISION_URL=http://127.0.0.1:8090
cd apps/interlocuteurs && npm run dev
```

In the UI, choose **Précision locale** (or leave **Auto**).

## API

- `GET /health` → `{ ok, device, hf_token, heuristic_fallback }`
- `POST /diarize` multipart field `audio` → `{ method, segments[{speaker,text,start,end,confidence?}] }`

## CPU note

CPU works but is slow on long sessions. Prefer a CUDA GPU for clinical-length files.
