# Murmure — résumé clinique (texte diarisé)

Application web (téléphone + ordinateur) pour **résumer** une diarisation **texte** : plan → document → journal.

Le **résumé** de Murmure part d’un texte. La diarisation Plaud vit dans l’app sœur **Interlocuteurs** (`apps/interlocuteurs`). Murmure peut aussi **découper un enregistrement par séance** (`/seances`) : une copie par séance, original intact, sans diarisation.

## Deux apps

| App | Rôle | Surfaces |
|-----|------|----------|
| **Interlocuteurs** | Diarisation Plaud → texte | `/mobile`, `/desktop` |
| **Murmure** | Résumé / compte rendu | `/mobile`, `/ipad`, `/desktop` |

## Chaîne produit

1. **Interlocuteurs** — import audio (Plaud…) → diarisation par interlocuteur → export Markdown / handoff
2. **Murmure** — import / collage / JSON diarisé → choix du plan → rédaction CR → journal

## Fonctionnalités Murmure

- **Depuis Interlocuteurs** : choisir un de ses fichiers Markdown enregistrés dans Interlocuteurs ; il devient une note du journal, comme avec le handoff
- Recevoir une narration depuis Interlocuteurs (handoff / presse-papiers / JSON Compte)
- Importer un fichier texte (`.md`, `.txt`) ou coller une diarisation
- Lire les notes mises en forme (titres, locuteurs en couleur, paragraphes), texte intégral ; « Modifier le texte » ouvre l’éditeur. Un locuteur à 0 % n’apparaît plus dans la liste, les pourcentages ni le nombre d’interlocuteurs
- Si la diarisation contient plusieurs séances, réunions ou dipôles, chaque partie s’affiche à part (notes et locuteurs) ; le plan et le compte rendu se choisissent partie par partie
- Découper automatiquement une diarisation d’après le texte (titres, dates, séparateurs, fins de séance, contenu de la narration). Si le texte est une seule partie, Murmure le dit. On peut indiquer le nombre de parties voulu, puis découper en ce nombre. « Relancer la détection » relit le texte déjà importé. Les coupes restent modifiables à la main : horodatage, passage, ou point du texte. Chaque coupe crée une partie, avec ses notes et son propre résumé
- Découper un enregistrement audio par séance (`/seances`) : l’original est conservé tel quel, chaque séance reçoit un fichier à part. Ce n’est pas une diarisation
- `/ipad` : confort tactile, une colonne en portrait, plan à côté des notes en paysage
- Choisir un plan de compte rendu (séance / réunion / dipôle), rédiger, valider dans le journal
- Persistance IndexedDB (v1 — pas de sync multi-appareil)
- Export JSON local, export .docx / .md

## Textes longs

Murmure résume le texte entier, quelle que soit sa source, jusqu’à **1 000 000 caractères** (plus de 8 heures d’enregistrement dense). Au-delà, un message invite à découper le texte.

Jusqu’à 14 000 caractères (20 000 pour une réunion), une seule requête `/api/report` rédige le compte rendu. Au-delà, le navigateur pilote des étapes courtes sur `/api/report/step` (`src/lib/long-report.ts`), six à la fois :

1. le texte est découpé en parties de 16 000 caractères au plus, chacune résumée en notes ;
2. si ces notes dépassent 48 000 caractères, elles sont condensées par groupes ;
3. les sections du compte rendu sont rédigées en parallèle à partir des notes, puis assemblées.

Chaque étape s’arrête au bout de 20 s et pèse bien moins de 512 Kio. L’avancement s’affiche, une étape en échec est réessayée, une partie trop lente est coupée en deux, et « Réessayer » reprend là où la rédaction s’est arrêtée tant que la page reste ouverte.

Au-delà de 30 000 mots, les notes s’affichent par tranches pour rester fluides sur téléphone ; « Tout afficher » les déplie.

Ordres de grandeur avec `gpt-4o-mini` (0,15 $ / 0,60 $ par million de jetons) :

| Enregistrement | Texte | Durée | Coût |
|---|---|---|---|
| 1 h | ~55 000 caractères | 15 à 30 s | moins de 0,01 $ |
| 8 h | ~450 000 à 700 000 caractères | 30 s à 1 min 30 | 0,03 à 0,05 $ |

## Depuis Interlocuteurs

Les deux apps publiées ont des bases séparées et ne peuvent pas s’appeler de serveur à serveur. Le bouton ouvre brièvement `/murmure` sur Interlocuteurs dans le même onglet, qui revient avec la liste des fichiers de la même personne connectée. La réponse est chiffrée pour cet onglet et voyage dans le fragment de l’URL. Accès en lecture seule, sans nouvelle connexion ni lien public. Détails dans `apps/interlocuteurs/README.md`.

La liste arrive par pages de 50 fichiers. Un fichier de plus de 1 000 000 caractères, la limite de rédaction de Murmure, est refusé avec un message qui invite à découper l’enregistrement. Si la réponse se perd en route, Murmure l’explique et propose de réessayer ; il ne repart jamais seul vers Interlocuteurs.

La date du fichier, ou celle transmise par le handoff, est reprise dans le compte rendu. Un texte collé sans date garde « Non précisé dans le texte ».

En local, lancer Murmure sur le port 3000 et Interlocuteurs sur le port 3010.

## HTTP 413 (Payload Too Large)

Sur l’hébergement Cursor, un **413** signifie que la requête dépasse la limite de taille de la passerelle. Historiquement, Murmure le déclenchait en envoyant de l’**audio** pour transcription ou diarisation (`/api/transcribe`, `/api/diarize-audio`). Ces routes ont été **retirées**. Le résumé n’envoie toujours pas d’audio. Le découpage par séance (`/api/seances`) accepte un enregistrement borné et refuse un fichier trop volumineux. Les routes texte (`/api/report`, `/api/diarize`) refusent aussi les corps excessifs avec un message clair.

## Démarrage local

```bash
npm install
npm run dev
```

Ouvrir [http://127.0.0.1:3000](http://127.0.0.1:3000) → choisir Téléphone, iPad ou Ordinateur.

Tests de la mise en forme, des textes longs, de l’échange avec Interlocuteurs, du découpage en parties et du découpage audio par séance : `npm test` (Node 22.18+).

Sans `OPENAI_API_KEY`, l’app fonctionne en mode démo (squelettes Markdown).

Interlocuteurs en local : `cd apps/interlocuteurs && npm run dev` → port 3010.

## Secrets (apps publiées Cursor)

| Nom | Rôle |
|-----|------|
| `OPENAI_API_KEY` | Rédaction CR + diarisation texte optionnelle |

## Structure

- `src/app` — Murmure (pages `/`, `/mobile`, `/ipad`, `/desktop`, `/seances` + API report / diarize texte / status / summarize / interlocuteurs / seances)
- `src/components` — UI (chooser, import texte, journal, détail)
- `src/lib` — IndexedDB, OpenAI texte, templates CR, ingest texte, mise en forme des notes (`notes-format.ts`)
- `apps/interlocuteurs` — diarisation audio dédiée
- `cursor/identity.ts` — identité viewer (apps privées / équipe)

## Licence

Privé.
