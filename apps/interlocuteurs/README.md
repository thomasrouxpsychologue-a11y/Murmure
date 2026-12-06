# Interlocuteurs

**Étape 1** du flux clinique : import **Plaud** (MP3/WAV) → diarisation **précise** → **narration texte** → enregistrer pour l’étape 2 (Murmure). Pas d’enregistrement micro.

## Pipeline principal

**pyannote/speaker-diarization-3.1 + faster-whisper** (alignement type WhisperX) via le sidecar local.

| Besoin | Détail |
|--------|--------|
| `HF_TOKEN` | Token Hugging Face — accepter les conditions de `pyannote/speaker-diarization-3.1` et `pyannote/segmentation-3.0` |
| GPU | **Fortement recommandé** (CUDA). CPU possible mais lent sur séances longues |
| Disque | ~5–10 Go de modèles au premier lancement |
| `DIARIZE_PRECISION_URL` | URL du sidecar vue depuis Next (ex. `http://127.0.0.1:8090`) |
| `DIARIZE_PRECISION_TOKEN` | Secret partagé avec le sidecar (`Authorization: Bearer …`) |

OpenAI `gpt-4o-transcribe-diarize` est le **moteur actif** tant que le sidecar précision n’est pas joignable ; pyannote redevient le défaut dès que `/health` répond.

**Anti-413 :** chaque import Plaud / drop est découpé en parties courtes (~45 s / ≤ ~1,5 Mo WAV, sous la limite passerelle ~3 Mo). Les parties sont diarisées **en parallèle** (×4) puis recollées.

## Surfaces

| URL | Usage |
|-----|--------|
| `/` | Choix Téléphone / Ordinateur |
| `/mobile` | Mobile / PWA : import Plaud depuis Fichiers → narration |
| `/desktop` | Bureau : glisser-déposer Plaud → narration → étape 2 |

Les deux appellent `/api/diarize-audio` ; l’UI choisit `precision` si le sidecar est up, sinon `openai`.

## Live

**https://interlocuteurs.apps.grok.bot** — Cursor hosting **ne peut pas** exécuter le GPU pyannote. La précision exige un sidecar externe (`DIARIZE_PRECISION_URL`). Sans URL joignable, OpenAI est sélectionné automatiquement.

## Local — démarrage recommandé

### 1. Sidecar précision (obligatoire pour le chemin principal)

```bash
cd apps/interlocuteurs/precision-sidecar
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

export HF_TOKEN=hf_...
export DIARIZE_PRECISION_TOKEN='generate-a-long-random-secret'
export WHISPER_MODEL=large-v3   # medium/small si CPU
export DIARIZE_DEVICE=auto      # cuda | cpu | auto
uvicorn server:app --host 127.0.0.1 --port 8090
```

Ou Docker (GPU) — port hôte en **127.0.0.1** uniquement :

```bash
cd apps/interlocuteurs/precision-sidecar
export HF_TOKEN=hf_...
export DIARIZE_PRECISION_TOKEN='generate-a-long-random-secret'
docker compose up
```

### 2. App Next (téléphone + bureau)

```bash
cd apps/interlocuteurs
npm install
export DIARIZE_PRECISION_URL=http://127.0.0.1:8090
export DIARIZE_PRECISION_TOKEN='même-secret-que-le-sidecar'
# optionnel secours :
# export OPENAI_API_KEY=sk-...
npm run dev
```

Ouvrir http://127.0.0.1:3010 → choisir **Téléphone** ou **Ordinateur**.

Sur téléphone (même Wi‑Fi) : `http://<ip-du-pc>:3010/mobile` — ou installer en PWA (manifest → start `/mobile`).

## Publish (Cursor)

1. Publier `apps/interlocuteurs` (app privée / équipe).
2. Lier les secrets Cursor :
   - `DIARIZE_PRECISION_URL` → URL **HTTPS** du sidecar GPU (tunnel / VPS)
   - `DIARIZE_PRECISION_TOKEN` → **même** secret que sur la machine sidecar
3. `OPENAI_API_KEY` déjà lié → diarisation utilisable immédiatement en mode OpenAI.
4. `HF_TOKEN` reste **uniquement** côté sidecar (ne **jamais** le binder dans l’app Next publiée).

### Ce que Thomas doit fournir (hors code)

| Élément | Où le saisir | Notes |
|---------|--------------|-------|
| URL du sidecar GPU | Secret Cursor `DIARIZE_PRECISION_URL` | `GET /health` avec Bearer token |
| Token partagé | Secret Cursor **et** env sidecar `DIARIZE_PRECISION_TOKEN` | Même valeur des deux côtés |
| `HF_TOKEN` | **Machine sidecar seulement** | Accepter les modèles pyannote gated ; pas dans Cursor app secrets |
| ffmpeg + CUDA | Machine sidecar | Voir `precision-sidecar/README.md` |

Sans URL + token joignables, l’app cloud reste sur OpenAI — c’est le comportement attendu.

## Extraction Project dédié

- Branche racine seule : `interlocuteurs-standalone-main`
- Doc store : `docs/diarisation-precision.md`
