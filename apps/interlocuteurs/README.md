# Interlocuteurs

Diarisation audio **précise** (qui parle quand) — surfaces **téléphone** et **ordinateur**, même backend.

## Pipeline principal

**pyannote/speaker-diarization-3.1 + faster-whisper** (alignement type WhisperX) via le sidecar local.

| Besoin | Détail |
|--------|--------|
| `HF_TOKEN` | Token Hugging Face — accepter les conditions de `pyannote/speaker-diarization-3.1` et `pyannote/segmentation-3.0` |
| GPU | **Fortement recommandé** (CUDA). CPU possible mais lent sur séances longues |
| Disque | ~5–10 Go de modèles au premier lancement |
| `DIARIZE_PRECISION_URL` | URL du sidecar vue depuis Next (ex. `http://127.0.0.1:8090`) |

OpenAI `gpt-4o-transcribe-diarize` reste un **secours explicite** uniquement (pas le défaut).

## Surfaces

| URL | Usage |
|-----|--------|
| `/` | Choix Téléphone / Ordinateur |
| `/mobile` | Mobile / PWA : micro + import, relecture tactile |
| `/desktop` | Bureau : glisser-déposer, frise large, exports |

Les deux appellent `/api/diarize-audio` avec `engine=precision` par défaut.

## Live

**https://interlocuteurs.apps.grok.bot** — pour la précision réelle, le sidecar doit tourner sur une machine joignable (`DIARIZE_PRECISION_URL`). Sans sidecar, l’UI indique clairement que le pipeline précision est off.

## Local — démarrage recommandé

### 1. Sidecar précision (obligatoire pour le chemin principal)

```bash
cd apps/interlocuteurs/precision-sidecar
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

export HF_TOKEN=hf_...
export WHISPER_MODEL=large-v3   # medium/small si CPU
export DIARIZE_DEVICE=auto      # cuda | cpu | auto
uvicorn server:app --host 127.0.0.1 --port 8090
```

Ou Docker (GPU) :

```bash
cd apps/interlocuteurs/precision-sidecar
export HF_TOKEN=hf_...
docker compose up
```

### 2. App Next (téléphone + bureau)

```bash
cd apps/interlocuteurs
npm install
export DIARIZE_PRECISION_URL=http://127.0.0.1:8090
# optionnel secours :
# export OPENAI_API_KEY=sk-...
npm run dev
```

Ouvrir http://127.0.0.1:3010 → choisir **Téléphone** ou **Ordinateur**.

Sur téléphone (même Wi‑Fi) : `http://<ip-du-pc>:3010/mobile` — ou installer en PWA (manifest → start `/mobile`).

## Publish (Cursor)

1. Publier `apps/interlocuteurs` (app privée / équipe).
2. Lier le secret `DIARIZE_PRECISION_URL` vers un sidecar hébergé (VPN / tunnel / machine GPU).
3. Optionnel : `OPENAI_API_KEY` pour le bouton « Secours OpenAI ».
4. `HF_TOKEN` reste **uniquement** côté sidecar (ne pas le mettre dans l’app Next publiée).

Sans sidecar joignable depuis le cloud, la diarisation précision ne démarrera pas — c’est voulu (qualité d’abord).

## Secrets

| Nom | Où | Rôle |
|-----|-----|------|
| `DIARIZE_PRECISION_URL` | Next | URL sidecar (requis pour le chemin principal) |
| `HF_TOKEN` | Sidecar | Modèles pyannote gated |
| `WHISPER_MODEL` | Sidecar | Défaut `large-v3` |
| `DIARIZE_DEVICE` | Sidecar | `auto` / `cuda` / `cpu` |
| `OPENAI_API_KEY` | Next | Secours cloud uniquement |

## Extraction Project dédié

- Branche racine seule : `interlocuteurs-standalone-main`
- Doc store : `docs/diarisation-precision.md`
