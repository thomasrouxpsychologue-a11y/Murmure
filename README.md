# Murmure — écriture à partir de la diarisation texte

Application web mobile-first (UI française) pour **importer une diarisation texte** (Interlocuteurs, Markdown, collage) et **rédiger** un compte rendu (séance / réunion / dipôle).

**Pas d’audio dans Murmure.** L’étape 1 (audio → diarisation précise) se fait dans l’app sœur **Interlocuteurs**.

## Chaîne produit

1. **Interlocuteurs** — import audio (Plaud…) → diarisation par interlocuteur → export Markdown / handoff
2. **Murmure** — import / collage / JSON diarisé → choix du plan → rédaction CR → journal

## Fonctionnalités

- Import fichier texte (`.md`, `.txt`) ou JSON handoff Interlocuteurs ; collage direct
- Fil exact : 1 texte → 2 prêt → 3 plan → 4 document → 5 validation
- Plans : CR séance, CR réunion, CR dipôle
- Journal IndexedDB, export JSON local, export .docx / .md
- Lien vers [interlocuteurs.apps.grok.bot](https://interlocuteurs.apps.grok.bot)

## HTTP 413 (Payload Too Large)

Sur l’hébergement Cursor, un **413** signifie que la requête dépasse la limite de taille de la passerelle. Historiquement, Murmure le déclenchait en envoyant de l’**audio** (`/api/transcribe`, `/api/diarize-audio`). Ces routes ont été **retirées** : plus d’upload audio, donc plus de 413 « fichier trop lourd » côté Murmure. Les routes texte (`/api/report`, `/api/diarize`) refusent aussi les corps excessifs avec un message clair.

## Démarrage local

```bash
npm install
npm run dev
```

Ouvrir [http://127.0.0.1:3000](http://127.0.0.1:3000).

Sans `OPENAI_API_KEY`, l’app fonctionne en mode démo (squelettes Markdown).

## Secrets (app publiée Cursor)

| Nom | Rôle |
|-----|------|
| `OPENAI_API_KEY` | Rédaction CR + diarisation texte optionnelle |

## Structure

- `src/app` — pages et routes API (report, diarize texte, status, summarize)
- `src/components` — UI (import texte, journal, détail)
- `src/lib` — IndexedDB, OpenAI texte, templates CR, ingest texte
- `apps/interlocuteurs` — app diarisation audio dédiée
- `cursor/identity.ts` — identité viewer (apps privées / équipe)

## Licence

Privé.
