# Interlocuteurs

**Diarisation seule** : import **Plaud** (MP3/WAV/…) → narration texte. Pas de résumé ici — utilisez **Murmure**. Pas d’enregistrement micro.

## Surfaces

| URL | Moteur | Usage |
|-----|--------|--------|
| `/` | — | Choix Téléphone / Ordinateur |
| `/mobile` | **OpenAI seul** | Import Plaud → narration — aucun bruit sidecar |
| `/ipad` | **OpenAI seul** | Mise en page large et tactile : deux colonnes en paysage, une en portrait |
| `/decoupe` | ffmpeg (serveur) | Découpe d’un audio sur sa forme d’onde, sur téléphone, iPad et ordinateur |
| `/desktop` | **pyannote (UI)** + OpenAI secours | Choix moteur + champs `DIARIZE_PRECISION_URL` / `DIARIZE_PRECISION_TOKEN` |

## Personnes présentes

- Après le choix du fichier, ou « Importer ce morceau » depuis `/decoupe`, une étape facultative demande les noms des personnes présentes et/ou leur nombre (1 à 10). « Passer cette étape » lance l’import sans aucune indication.
- Le nombre limite les références de voix et contraint le regroupement des voix entre les parties ; une voix restée sans empreinte reprend alors celle des fenêtres d’analyse qui la couvrent. S’il manque des voix, une voix brève mais distincte peut former son propre groupe, et l’affinage final sépare une voix qui en réunit deux nettement différentes. Sans indice suffisant, aucune voix n’est inventée. Deux noms ou plus valent ce nombre ; un nom seul ne le fixe pas.
- Les noms rejoignent le vocabulaire de transcription. Une voix reçoit un nom quand les paroles le montrent : présentation, interpellation suivie d’une réponse, ou élimination quand tout le monde est listé. Sinon elle reste « Locuteur N » et les noms libres sont proposés dans le résultat.
- L’option « Noms donnés dans l’ordre de prise de parole » attribue les noms dans cet ordre.
- La dernière liste est gardée sur l’appareil et peut être reprise ou oubliée.

## Pipeline anti-502

- Tous les formats, téléphone et ordinateur : le fichier est envoyé en tranches de 192 Kio (`phase=stage`) stockées en SQL. Aucun décodage Web Audio.
- Les tranches partent une par une sur Safari et 4 en parallèle ailleurs, puis une par une au moindre incident.
- Un WAV PCM est réduit en 16 kHz mono tranche par tranche avant l’envoi ; dès qu’il dépasse une tranche il part en ADPCM 4 bits (8 Ko/s), ce qui divise les envois par quatre et permet 2 h d’enregistrement.
- `phase=run` prépare l’audio par tranches de 5 min enchaînées tant que la requête reste courte : ffmpeg décode une fenêtre et la stocke en ADPCM. Un WAV déjà en 16 kHz mono est lu directement.

- `phase=part` décode une fenêtre d’au plus 45 s (chevauchement 2 s) en PCM 16 kHz et lance trois appels OpenAI en parallèle ; le résultat est mis en cache, donc un nouvel essai est sans risque.
- `phase=refs` choisit sur le serveur, avant toute transcription, un court extrait de chaque voix principale. Tous les appels peuvent alors partir ensemble avec les mêmes références de voix.
- Le découpage vise la durée totale la plus courte, sur `/mobile`, `/ipad` et `/desktop` : 4 appels en parallèle, d’environ 26 s au plus, répartis pour occuper toutes les voies. Quand OpenAI ralentit, les appels raccourcissent ; après un 429 ou une erreur de passerelle, moins d’appels partent en même temps. Un appel trop lent est aussitôt redécoupé, sans être répété tel quel. La réponse est lue en flux : le début déjà reçu est conservé et l’appel suivant reprend à cet endroit.
- Des crédits OpenAI épuisés arrêtent l’import immédiatement, avec un message qui le dit.
- Un échec définitif arrête les requêtes en cours et affiche l’étape et son statut, par exemple `[transcription 3/6 · HTTP 500]`.
- Le build échoue si le binaire ffmpeg embarqué manque.
- `phase=done` libère l’import.

## Découpe

- `/decoupe` affiche la forme d’onde d’un audio avec un axe temporel, un zoom, un défilement et la lecture. Les coupes se placent au toucher ou au glisser, en saisissant un temps, en N parties égales ou toutes les X secondes.
- `/api/decoupe` reçoit le fichier en tranches de 192 Kio. ffmpeg calcule la forme d’onde et les coupes par étapes courtes ; chaque morceau revient en tranches de 192 Kio au plus. Aucun décodage Web Audio : la lecture passe par un élément `<audio>`, avec des extraits MP3 du serveur si le navigateur ne lit pas le format.
- L’export garde le format d’origine quand c’est possible (MP3, M4A, OGG, Opus, WEBM, WAV, FLAC, AIFF, CAF, WMA), sinon MP3 ou WAV. « Tout exporter » produit une archive ZIP. Le navigateur garde au plus 128 Mio d’exports sur téléphone et tablette (320 Mio sur ordinateur) ; les conversions WAV et MP3 sont ajustées pour tenir dans cette limite.
- « Importer ce morceau » envoie le morceau vers `/mobile`, `/ipad` ou `/desktop`, où il suit l’import habituel, étape des personnes présentes comprise.
- Mêmes limites que l’import : 2 h et 128 Mio envoyés. Un WAV PCM plus lourd (jusqu’à 1 Gio) est réduit en mono pendant l’envoi.

## Historique

- Chaque import réussi est enregistré dans la table Postgres `diarization_history`, propre à l’utilisateur connecté : titre, date de début, moteur, locuteurs, segments horodatés, durée et narration Markdown.
- Les renommages de locuteurs et les modifications du Markdown sont enregistrés automatiquement.
- L’historique s’affiche sur `/`, `/mobile`, `/ipad` et `/desktop`. On peut y rouvrir ou supprimer une diarisation.
- Chaque entrée a aussi son fichier `.md` dans la table `diarization_markdown` : titre, date (heure de Paris), durée, locuteurs et transcription complète. Il est écrit en même temps que l’entrée, suit chaque renommage ou modification et disparaît avec elle. Les entrées plus anciennes reçoivent le leur à la première lecture.
- Chaque entrée s’ouvre en Markdown (`.md`) ou en texte brut (`.txt`) : le fichier enregistré, modifications comprises, s’affiche et peut être téléchargé.
- `/api/history` transfère les entrées par morceaux sous la limite de la passerelle. Les tables `audio_stage_*` restent temporaires.

## Fichiers accessibles depuis Murmure

- `GET /api/markdown` liste et lit les fichiers de l’utilisateur connecté, en lecture seule et depuis les pages d’Interlocuteurs uniquement.
- Les deux apps publiées ont chacune leur base, et l’hébergement ne laisse passer entre elles qu’une navigation de l’onglet. « Depuis Interlocuteurs » ouvre donc `/murmure` dans le même onglet ; cette page lit les fichiers puis revient aussitôt vers Murmure.
- La réponse voyage dans le fragment de l’URL, qu’aucun serveur ne reçoit, chiffrée pour une clé à usage unique gardée par l’onglet de Murmure. Elle ne part que vers `https://murmure-5075.apps.grok.bot`, et seulement si la même personne est connectée aux deux apps.
- La liste arrive par pages de 50 fichiers. Les fichiers récents l’accompagnent ; un autre fichier demande un second aller-retour. Au-delà du million de caractères que Murmure sait résumer (plus de 8 heures d’enregistrement), le fichier est refusé avec un message clair. `src/lib/murmure-bridge.ts` doit rester identique à son double dans Murmure.

## Live

**https://interlocuteurs.apps.grok.bot** — app privée Cursor (chip `…2026-12-30h`).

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
