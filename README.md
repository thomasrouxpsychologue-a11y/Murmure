# Murmure — journal vocal

Application web mobile-first (UI française) pour enregistrer ou importer un audio, le transcrire (OpenAI Whisper), et le classer dans un journal par jour.

## Fonctionnalités

- Enregistrement micro navigateur + import de fichier audio
- Transcription via Whisper (`OPENAI_API_KEY`) ou **mode démo** explicite si la clé manque
- Entrées de journal : date/heure, titre éditable, transcription, résumé court optionnel
- Liste par jour, détail, recherche dans les transcriptions
- Persistance **IndexedDB** dans le navigateur (v1 — pas de sync multi-appareil)

## Démarrage local

```bash
npm install
npm run dev
```

Ouvrir [http://127.0.0.1:3000](http://127.0.0.1:3000).

Sans `OPENAI_API_KEY`, l’app fonctionne en mode démo et enregistre tout de même une entrée placeholder.

## Clé API (app publiée Cursor)

1. Ouvrir **Cursor → Secrets** (ou la page Secrets du dashboard)
2. Ajouter / lier le secret nommé exactement `OPENAI_API_KEY`
3. Republier l’app si besoin pour que le runtime la prenne en compte

Ne jamais committer la clé. Elle n’est lue que côté serveur (`/api/transcribe`, `/api/summarize`).

## Structure

- `src/app` — pages et routes API
- `src/components` — UI (capturer, journal, détail)
- `src/lib` — IndexedDB, helpers OpenAI, types
- `cursor/identity.ts` — identité viewer (apps privées / équipe)

## Licence

Prototype privé.
