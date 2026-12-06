# Interlocuteurs

**Étape 1** du flux clinique : import **Plaud** (MP3/WAV) → diarisation → **narration texte** → enregistrer pour l’étape 2 (Murmure). Pas d’enregistrement micro.

## Surfaces

| URL | Moteur | Usage |
|-----|--------|--------|
| `/` | — | Choix Téléphone / Ordinateur |
| `/mobile` | **OpenAI seul** | Import Plaud → narration → étape 2 — aucun bruit sidecar |
| `/desktop` | **pyannote (UI)** + OpenAI secours | Choix moteur + champs `DIARIZE_PRECISION_URL` / `DIARIZE_PRECISION_TOKEN` (placeholders jusqu’aux secrets) |

## Moteurs

- **OpenAI** `gpt-4o-transcribe-diarize` via `OPENAI_API_KEY` — chemin téléphone, et secours bureau.
- **Précision** pyannote + Whisper via sidecar externe — visible sur `/desktop` ; activé quand `DIARIZE_PRECISION_URL` + `DIARIZE_PRECISION_TOKEN` sont liés et `/health` répond.

**Anti-413 :** chaque import Plaud / drop est découpé en parties courtes (~45 s / ≤ ~1,5 Mo WAV, sous la limite passerelle ~3 Mo). Les parties sont diarisées **en parallèle** (×4) puis recollées.

## Live

**https://interlocuteurs.apps.grok.bot** — app privée Cursor.

| Secret | Rôle |
|--------|------|
| `OPENAI_API_KEY` | Requis (téléphone + secours bureau) |
| `DIARIZE_PRECISION_URL` | Optionnel — URL HTTPS du sidecar GPU |
| `DIARIZE_PRECISION_TOKEN` | Optionnel — même secret que le sidecar |

`HF_TOKEN` reste **uniquement** sur la machine sidecar (`services/interlocuteurs-precision-sidecar`) — jamais dans l’app Next publiée.

## Local

```bash
cd apps/interlocuteurs
npm install
export OPENAI_API_KEY=sk-...
# plus tard, pour le chemin précision :
# export DIARIZE_PRECISION_URL=http://127.0.0.1:8090
# export DIARIZE_PRECISION_TOKEN=...
npm run dev
```

Ouvrir http://127.0.0.1:3010 → choisir **Téléphone** ou **Ordinateur**.

## Publish (Cursor)

1. Publier `apps/interlocuteurs` (app privée / équipe).
2. Lier `OPENAI_API_KEY`.
3. Quand le sidecar GPU existe : lier `DIARIZE_PRECISION_URL` + `DIARIZE_PRECISION_TOKEN`, puis republier.
4. Le dossier `services/interlocuteurs-precision-sidecar` n’est **pas** inclus dans le package publié.

## Extraction Project dédié

- Branche racine seule : `interlocuteurs-standalone-main`
- Doc store : `docs/diarisation-precision.md`
