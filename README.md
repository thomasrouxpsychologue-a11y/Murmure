# Murmure — résumé clinique

Application web (téléphone + ordinateur) pour **résumer** une narration : plan → document → journal.

La **diarisation Plaud** vit dans l’app sœur **Interlocuteurs** (`apps/interlocuteurs`).

## Deux apps

| App | Rôle | Surfaces |
|-----|------|----------|
| **Interlocuteurs** | Diarisation Plaud → texte | `/mobile`, `/desktop` |
| **Murmure** | Résumé / compte rendu | `/mobile`, `/desktop` |

## Fonctionnalités Murmure

- Recevoir une narration depuis Interlocuteurs (handoff / presse-papiers / JSON Compte)
- Choisir un plan de compte rendu, rédiger, valider dans le journal
- Persistance IndexedDB (v1 — pas de sync multi-appareil)
- Import audio optionnel (Whisper) si besoin — préférer Interlocuteurs pour Plaud

## Démarrage local

```bash
npm install
npm run dev
```

Ouvrir [http://127.0.0.1:3000](http://127.0.0.1:3000) → choisir Téléphone ou Ordinateur.

Interlocuteurs en local : `cd apps/interlocuteurs && npm run dev` → port 3010.

## Secrets (apps publiées Cursor)

| Nom | Rôle |
|-----|------|
| `OPENAI_API_KEY` | Whisper / résumé / diarisation Interlocuteurs |

## Structure

- `src/app` — Murmure (pages + API résumé / report)
- `apps/interlocuteurs` — diarisation dédiée
- `services/interlocuteurs-precision-sidecar` — sidecar GPU optionnel (hors publish)

## Licence

Privé.
