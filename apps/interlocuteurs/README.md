# Interlocuteurs

Application séparée de Murmure : **import audio → diarisation précise par interlocuteur → export Markdown**.

Pas de journal, pas de compte rendu.

## Local

```bash
cd apps/interlocuteurs
npm install
npm run dev
```

Ouvre http://127.0.0.1:3010 — nécessite `OPENAI_API_KEY` pour la diarisation vocale (`gpt-4o-transcribe-diarize`).
