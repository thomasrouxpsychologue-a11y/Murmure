# Interlocuteurs

Application séparée de Murmure : **import audio → diarisation précise par interlocuteur → frise / renommage → export JSON · SRT · Markdown**.

Pas de journal, pas de compte rendu.

## Live

**https://interlocuteurs.apps.grok.bot** (Private — secret `OPENAI_API_KEY`)

## Moteurs

| Moteur | Env | Usage |
|--------|-----|--------|
| **OpenAI** `gpt-4o-transcribe-diarize` | `OPENAI_API_KEY` | Défaut cloud / app publiée |
| **Précision locale** pyannote + Whisper | `DIARIZE_PRECISION_URL` (+ `HF_TOKEN` côté sidecar) | Meilleure précision (chevauchements, tours courts) — GPU conseillé |

Détails et compromis : [`precision-sidecar/README.md`](./precision-sidecar/README.md).

## Local

```bash
cd apps/interlocuteurs
npm install
npm run dev
```

Ouvre http://127.0.0.1:3010.

Sans `OPENAI_API_KEY`, la diarisation cloud est indisponible (sauf sidecar précision).

### Sidecar précision (optionnel)

```bash
cd precision-sidecar
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
export HF_TOKEN=hf_...
uvicorn server:app --host 127.0.0.1 --port 8090
```

Puis, pour l’app Next :

```bash
export DIARIZE_PRECISION_URL=http://127.0.0.1:8090
npm run dev
```

## Extraction vers un dépôt / Project dédiés

Le handoff est prêt :

- Branche GitHub (arbre racine seule) : `interlocuteurs-standalone-main` sur [Murmure](https://github.com/thomasrouxpsychologue-a11y/Murmure/tree/interlocuteurs-standalone-main)
- Guide Cursor Project : voir le doc store `docs/handoff-projet-interlocuteurs.md`

Tant que le Project Cursor **Interlocuteurs** n’a pas repris le publish, **ne pas supprimer** ce dossier : il reste lié à l’app live.

## Secrets

| Nom | Rôle |
|-----|------|
| `OPENAI_API_KEY` | Diarisation vocale cloud |
| `DIARIZE_PRECISION_URL` | URL du sidecar local (ex. `http://127.0.0.1:8090`) |
| `HF_TOKEN` | Côté sidecar uniquement (modèles pyannote) |
