# Interlocuteurs

**Diarisation seule** : import **Plaud** (MP3/WAV/…) → narration texte. Pas de résumé ici — utilisez **Murmure**. Pas d’enregistrement micro.

## Surfaces

| URL | Moteur | Usage |
|-----|--------|--------|
| `/` | — | Choix Téléphone / Ordinateur |
| `/mobile` | **OpenAI seul** | Import Plaud → narration — aucun bruit sidecar |
| `/desktop` | **pyannote (UI)** + OpenAI secours | Choix moteur + champs `DIARIZE_PRECISION_URL` / `DIARIZE_PRECISION_TOKEN` |

## Pipeline anti-502

- Tous les formats, téléphone et ordinateur : le fichier est envoyé en tranches de 192 Kio (`phase=stage`) stockées en SQL. Aucun décodage Web Audio.
- Un WAV PCM est réduit en 16 kHz mono tranche par tranche avant l’envoi ; dès qu’il dépasse une tranche il part en ADPCM 4 bits (8 Ko/s), ce qui divise les envois par quatre et permet 2 h d’enregistrement.
- `phase=run` prépare l’audio par tranches de 5 min enchaînées tant que la requête reste courte : ffmpeg décode une fenêtre et la stocke en ADPCM. Un WAV déjà en 16 kHz mono est lu directement.

- `phase=part` décode une fenêtre d’au plus 45 s (chevauchement 2 s) en PCM 16 kHz et lance trois appels OpenAI en parallèle ; le résultat est mis en cache, donc un nouvel essai est sans risque.
- Un échec définitif arrête les requêtes en cours et affiche l’étape et son statut, par exemple `[transcription 3/6 · HTTP 500]`.
- Le build échoue si le binaire ffmpeg embarqué manque.
- `phase=done` libère l’import.

## Reprise après verrouillage

- Pendant l’import, la page demande un verrou d’écran (Screen Wake Lock) quand le navigateur l’accepte, et le redemande au retour.
- iOS suspend Safari quand l’écran est verrouillé : la page n’envoie plus de requêtes. Seules celles déjà reçues par le serveur se terminent.
- Le serveur garde la progression (tranches reçues, préparation, parties transcrites) et les réglages de l’import, liés à l’utilisateur connecté, jusqu’à 12 h après la dernière activité.
- Au retour sur la page, ou après un rechargement de l’onglet, `phase=resume` indique où reprendre. Les tranches pas encore envoyées restent dans IndexedDB ; à défaut, il suffit de choisir le même fichier.
- Un bail par partie (`audio_stage_leases`) fait attendre une requête en double au lieu de relancer OpenAI.
- L’entrée d’historique reprend l’identifiant de l’import, et l’import n’est libéré qu’une fois cette entrée enregistrée.

## Historique

- Chaque import réussi est enregistré dans la table Postgres `diarization_history`, propre à l’utilisateur connecté : titre, date de début, moteur, locuteurs, segments horodatés, durée et narration Markdown.
- Les renommages de locuteurs et les modifications du Markdown sont enregistrés automatiquement.
- L’historique s’affiche sur `/`, `/mobile` et `/desktop`. On peut y rouvrir ou supprimer une diarisation.
- `/api/history` transfère les entrées par morceaux sous la limite de la passerelle. Les tables `audio_stage_*` restent temporaires.

## Live

**https://interlocuteurs.apps.grok.bot** — app privée Cursor (chip `…2026-12-29e`).

| Secret | Rôle |
|--------|------|
| `OPENAI_API_KEY` | Requis (téléphone + secours bureau) |
| `DIARIZE_PRECISION_URL` | Optionnel — URL HTTPS du sidecar GPU |
| `DIARIZE_PRECISION_TOKEN` | Optionnel — même secret que le sidecar |

## Local

```bash
cd apps/interlocuteurs
npm install
export OPENAI_API_KEY=sk-...
npm run dev
```

Ouvrir http://127.0.0.1:3010 → **Téléphone** ou **Ordinateur**.

Avant publish : `npm run audit:phone` puis un import réel sur `/mobile` et `/desktop`.
