# Precision diarization sidecar (pyannote + Whisper) — **primary engine**

Local HTTP service. Interlocuteurs defaults to this path (`engine=precision`).

## Requirements (read carefully)

1. **Hugging Face token** `HF_TOKEN`
   - Create a token at https://huggingface.co/settings/tokens
   - Accept the user conditions for:
     - https://huggingface.co/pyannote/speaker-diarization-3.1
     - https://huggingface.co/pyannote/segmentation-3.0
2. **GPU (CUDA) strongly recommended** for clinical / interview-length audio.
   - CPU works with `DIARIZE_DEVICE=cpu` and a smaller `WHISPER_MODEL` (`medium` / `small`) but is slow.
3. **Disk** — first run downloads ~5–10 Go of models into the HF / torch cache.
4. **RAM** — ≥8 Go free recommended; 16 Go+ comfortable with `large-v3`.

## Pipeline

1. **pyannote/speaker-diarization-3.1** — who speaks when (overlap-aware)
2. **faster-whisper** — French ASR with word timestamps
3. **Alignment** — words → speaker intervals (WhisperX-style)

Short turns and overlaps are preserved for the Interlocuteurs timeline.

## Setup (venv)

```bash
cd apps/interlocuteurs/precision-sidecar
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

export HF_TOKEN=hf_...
export WHISPER_MODEL=large-v3
export DIARIZE_DEVICE=auto
uvicorn server:app --host 127.0.0.1 --port 8090
```

## Setup (Docker + NVIDIA)

```bash
export HF_TOKEN=hf_...
docker compose up
```

## Wire the Next app

```bash
export DIARIZE_PRECISION_URL=http://127.0.0.1:8090
cd apps/interlocuteurs && npm run dev
```

Phone and desktop UIs both use this URL.

## API

- `GET /health` → `{ ok, device, hf_token, heuristic_fallback }`
- `POST /diarize` multipart `audio` → `{ method, segments[{speaker,text,start,end,confidence?}] }`

## Dev-only heuristic

`ALLOW_HEURISTIC_FALLBACK=1` enables a coarse VAD path if pyannote fails — **not** for clinical use.
