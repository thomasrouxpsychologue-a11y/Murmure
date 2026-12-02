# Murmure — journal audio → texte

Application web mobile-first (UI française) pour **importer** un audio (Plaud Note Pro, téléphone, MEGA, tout fichier), le transcrire (OpenAI Whisper), et le classer dans un journal par jour.

**Pas d’enregistrement micro** — Murmure retranscrit uniquement.

## Fonctionnalités

- Import fichier audio + import depuis MEGA.nz
- Transcription via Whisper (`OPENAI_API_KEY`) ou **mode démo** explicite si la clé manque
- Entrées de journal : date/heure, titre éditable, transcription, résumé court optionnel
- Liste par jour, détail, recherche dans les transcriptions
- Persistance **IndexedDB** dans le navigateur (v1 — pas de sync multi-appareil)
- Sauvegarde journal JSON sur MEGA, **isolée par compte** Cursor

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
| `OPENAI_API_KEY` | Whisper + résumé |
| `MEGA_EMAIL` / `MEGA_PASSWORD` | Import audio + sauvegarde journal |
| `MEGA_AUDIO_FOLDER` | Optionnel — dossier MEGA à scanner (ex. `Audio`) |

Ne jamais committer les secrets. Ils ne sont lus que côté serveur.

## Structure

- `src/app` — pages et routes API
- `src/components` — UI (import, journal, détail, MEGA)
- `src/lib` — IndexedDB, helpers OpenAI / MEGA, types
- `cursor/identity.ts` — identité viewer (apps privées / équipe)

## Licence

Privé.
