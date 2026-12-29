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
- `phase=run` prépare l’audio par étapes de 20 à 40 min : ffmpeg décode une fenêtre et la stocke en ADPCM. Un WAV déjà en 16 kHz mono est lu directement.
- `phase=part` décode une fenêtre d’au plus 45 s (chevauchement 2 s) en PCM 16 kHz et lance trois appels OpenAI en parallèle ; le résultat est mis en cache, donc un nouvel essai est sans risque.
- Transcription en français : `gpt-4o-transcribe-diarize` (`language=fr`) fournit les locuteurs et les temps, `gpt-transcribe` (`languages[]=fr`) fournit le texte, réparti ensuite sur les tours de parole. Le modèle de diarisation rend souvent en anglais une vraie réunion en français. Aucun `prompt` n’est envoyé aux modèles de transcription.
- Chaque mot français est placé dans le temps grâce à `whisper-1` (`language=fr`, horodatage par mot), dont seuls les temps sont utilisés. Si cet appel échoue ou tarde, le texte est réparti selon la durée des tours.
- Tout passage dans une autre langue est traduit en français phrase par phrase (`gpt-5.4-mini`, `gpt-4.1-mini` en secours) avant d’être renvoyé. Les locuteurs et les temps restent les mêmes. Un passage qui semble encore étranger est retraduit une fois ; les titres, noms et mots empruntés dans une phrase française ne bloquent jamais l’import.
- Les coupes entre parties sont placées dans un silence proche, sans ajouter de partie.
- Chaque voix reçoit une empreinte vocale calculée sur le serveur (modèle WeSpeaker, voir `models/README.md`). Une fois toutes les parties transcrites, les voix sont regroupées pour garder les mêmes locuteurs sur tout l’import. Si le modèle est indisponible ou désactivé (`VOICE_EMBEDDINGS=off`), les étiquettes d’OpenAI sont conservées.
- Pendant la transcription, le serveur calcule aussi des empreintes sur des fenêtres de 2 s. Après le regroupement, chaque mot est comparé à l’empreinte globale de chaque locuteur et change de locuteur quand la voix contredit nettement l’étiquette. Une dernière relecture ramène sur la fin de phrase la plus proche un changement de locuteur tombé au milieu d’une phrase. Les interjections courtes et autonomes sont conservées ; ces passes déplacent des mots sans en ajouter ni en retirer.
- Les parties sont recollées mot à mot sur le chevauchement, sans répéter le texte commun. Deux tours consécutifs du même locuteur séparés de 2 s au plus (5 s au milieu d’une phrase) sont réunis.
- Options facultatives : nombre de locuteurs (1 à 10) et vocabulaire, envoyé à `gpt-transcribe` par `keywords[]`.
- Les erreurs passagères (réseau, 429, 5xx, pages HTML de passerelle) sont réessayées ; une partie trop lente est redécoupée, et les suivantes aussi si cela se répète.
- Chaque requête au serveur répond en 24 s au plus, transcription, traduction et empreintes vocales comprises. Le regroupement des locuteurs et la relecture finale se font dans le navigateur.
- `phase=done` libère l’import.

## Live

**https://interlocuteurs.apps.grok.bot** — app privée Cursor (chip `…2026-12-29c`).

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
