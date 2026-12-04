# Interlocuteurs

Application séparée de Murmure : **import audio → diarisation précise par interlocuteur → export Markdown**.

Pas de journal, pas de compte rendu.

## Live

**https://interlocuteurs.apps.grok.bot** (Private — secret `OPENAI_API_KEY`)

## Extraction vers un dépôt / Project dédiés

Le handoff est prêt :

- Branche GitHub (arbre racine seule) : `interlocuteurs-standalone-main` sur [Murmure](https://github.com/thomasrouxpsychologue-a11y/Murmure/tree/interlocuteurs-standalone-main)
- Guide Cursor Project : voir le doc store `docs/handoff-projet-interlocuteurs.md`

Tant que le Project Cursor **Interlocuteurs** n’a pas repris le publish, **ne pas supprimer** ce dossier : il reste lié à l’app live.

## Local

```bash
cd apps/interlocuteurs
npm install
npm run dev
```

Ouvre http://127.0.0.1:3010 — nécessite `OPENAI_API_KEY` pour la diarisation vocale (`gpt-4o-transcribe-diarize`).
