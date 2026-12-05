# Murmure — journal audio → texte

Application web mobile-first (UI française) pour **importer** un audio (Plaud Note Pro, téléphone, tout fichier), le transcrire (OpenAI Whisper), et le classer dans un journal par jour.

**Pas d’enregistrement micro** — Murmure retranscrit uniquement.

## Fonctionnalités

- Import fichier audio local
- Transcription via Whisper (`OPENAI_API_KEY`) ou **mode démo** explicite si la clé manque
- **Diarisation** structurée (qui parle quand) : frise, renommage des locuteurs, export JSON / SRT / Markdown
- Entrées de journal : date/heure, titre éditable, transcription, résumé court optionnel
- Liste par jour, détail, recherche dans les transcriptions
- Persistance **IndexedDB** dans le navigateur (v1 — pas de sync multi-appareil)
- Export JSON local du journal (onglet Compte)
- App dédiée **Interlocuteurs** (`apps/interlocuteurs`) — diarisation seule ; pipeline **principal** pyannote + Whisper ; surfaces `/mobile` (PWA) et `/desktop`
- Lien produit : Interlocuteurs → **Enregistrer dans Murmure** (journal IndexedDB) ; Murmure → lien vers `interlocuteurs.apps.grok.bot`

## Démarrage local

```bash
npm install
npm run dev
```

Ouvrir [http://127.0.0.1:3000](http://127.0.0.1:3000).

Sans `OPENAI_API_KEY`, l’app fonctionne en mode démo et enregistre tout de même une entrée placeholder.

## Secrets (app publiée Cursor)

| Nom | Rôle |
|-----|------|
| `OPENAI_API_KEY` | Whisper + résumé ; secours diarisation si pas de sidecar |
| `DIARIZE_PRECISION_URL` | Sidecar pyannote (chemin de diarisation principal) |
| `HF_TOKEN` | Sidecar uniquement — modèles pyannote gated |

Ne jamais committer les secrets. Ils ne sont lus que côté serveur.

## Structure

- `src/app` — pages et routes API
- `src/components` — UI (import, journal, détail, frise diarisation)
- `src/lib` — IndexedDB, helpers OpenAI, diarisation structurée, types
- `apps/interlocuteurs` — app diarisation dédiée + `precision-sidecar/`
- `cursor/identity.ts` — identité viewer (apps privées / équipe)

## Licence

Privé.
