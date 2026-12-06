# Interlocuteurs

**Étape 1** du flux clinique : import **Plaud** (MP3/WAV) → diarisation **OpenAI** → **narration texte** → enregistrer pour l’étape 2 (Murmure). Pas d’enregistrement micro. Pas de sidecar GPU dans ce package publié.

## Moteur

OpenAI `gpt-4o-transcribe-diarize` via `OPENAI_API_KEY`.

**Anti-413 :** chaque import Plaud / drop est découpé en parties courtes (~45 s / ≤ ~1,5 Mo WAV, sous la limite passerelle ~3 Mo). Les parties sont diarisées **en parallèle** (×4) puis recollées.

## Surfaces

| URL | Usage |
|-----|--------|
| `/` | Choix Téléphone / Ordinateur |
| `/mobile` | Mobile / PWA : import Plaud depuis Fichiers → narration |
| `/desktop` | Bureau : glisser-déposer Plaud → narration → étape 2 |

## Live

**https://interlocuteurs.apps.grok.bot** — app privée Cursor. Secret requis : `OPENAI_API_KEY`.

## Local

```bash
cd apps/interlocuteurs
npm install
export OPENAI_API_KEY=sk-...
npm run dev
```

Ouvrir http://127.0.0.1:3010 → choisir **Téléphone** ou **Ordinateur**.

Sur téléphone (même Wi‑Fi) : `http://<ip-du-pc>:3010/mobile` — ou installer en PWA (manifest → start `/mobile`).

## Publish (Cursor)

1. Publier `apps/interlocuteurs` (app privée / équipe).
2. Lier le secret `OPENAI_API_KEY`.
3. Le dossier `services/interlocuteurs-precision-sidecar` (repo) n’est **pas** inclus dans le package publié.

## Extraction Project dédié

- Branche racine seule : `interlocuteurs-standalone-main`
- Doc store : `docs/diarisation-precision.md`
