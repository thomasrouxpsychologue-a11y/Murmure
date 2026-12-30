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

- Après le choix du fichier, ou « Importer ce morceau » depuis `/decoupe`, une étape facultative demande les noms des personnes présentes et/ou leur nombre (1 à 20). « Passer cette étape » lance l’import sans aucune indication.
- Le nombre limite les références de voix et contraint le regroupement des voix entre les parties ; une voix restée sans empreinte reprend alors celle des fenêtres d’analyse qui la couvrent. S’il manque des voix, une voix brève mais distincte peut former son propre groupe, et l’affinage final sépare une voix qui en réunit deux nettement différentes. Sans indice suffisant, aucune voix n’est inventée. Deux noms ou plus valent ce nombre ; un nom seul ne le fixe pas.
- Les noms rejoignent le vocabulaire de transcription. Une voix reçoit un nom quand les paroles le montrent : présentation, interpellation suivie d’une réponse, ou élimination quand tout le monde est listé. Sinon elle reste « Locuteur N » et les noms libres sont proposés dans le résultat.
- L’option « Noms donnés dans l’ordre de prise de parole » attribue les noms dans cet ordre.
- La dernière liste est gardée sur l’appareil et peut être reprise ou oubliée.

## Pipeline anti-502

- Tous les formats, téléphone et ordinateur : le fichier est envoyé en tranches de 192 Kio (`phase=stage`) stockées en SQL. Aucun décodage Web Audio.
- Les tranches partent une par une sur Safari et 4 en parallèle ailleurs, puis une par une au moindre incident.
- Un WAV PCM est réduit en 16 kHz mono tranche par tranche avant l’envoi ; dès qu’il dépasse une tranche il part en ADPCM 4 bits (8 Ko/s), ce qui divise les envois par quatre et permet 6 h d’enregistrement.
- `phase=run` prépare l’audio par tranches de 5 min enchaînées tant que la requête reste courte : ffmpeg décode une fenêtre et la stocke en ADPCM. Un WAV déjà en 16 kHz mono est lu directement.

- `phase=part` décode une fenêtre d’au plus 45 s (chevauchement 2 s) en PCM 16 kHz et lance trois appels OpenAI en parallèle ; le résultat est mis en cache, donc un nouvel essai est sans risque.
- `phase=refs` choisit sur le serveur, avant toute transcription, un court extrait de chaque voix principale. Tous les appels peuvent alors partir ensemble avec les mêmes références de voix.
- Le découpage vise la durée totale la plus courte, sur `/mobile`, `/ipad` et `/desktop` : 4 appels en parallèle, d’environ 26 s au plus, répartis pour occuper toutes les voies. Quand OpenAI ralentit, les appels raccourcissent ; après un 429 ou une erreur de passerelle, moins d’appels partent en même temps. Un appel trop lent est aussitôt redécoupé, sans être répété tel quel. La réponse est lue en flux : le début déjà reçu est conservé et l’appel suivant reprend à cet endroit.
- Des crédits OpenAI épuisés arrêtent l’import immédiatement, avec un message qui le dit.
- Un échec définitif arrête les requêtes en cours et affiche l’étape et son statut, par exemple `[transcription 3/6 · HTTP 500]`.
- Le build échoue si le binaire ffmpeg embarqué manque.
- `phase=done` libère l’import.
- Au-delà de 128 Mio, le navigateur lit chaque tranche au moment de l’envoyer (sur Safari, depuis une copie temporaire dans IndexedDB) et ffmpeg lit le fichier directement dans la base, par un serveur HTTP local à l’instance. Si l’hôte bloque ce serveur local, ffmpeg passe par des fichiers temporaires : le passage utile seulement pour un MP3 ou un AAC brut, le fichier entier sinon, avec un message clair quand le disque temporaire manque.
- Tout l’audio temporaire (imports, sessions de découpe et exports de tous les utilisateurs) partage 512 Mio dans la base, qui garde aussi l’historique. Les sessions inactives cèdent leur place en premier. Quand la place manque ou que la base est pleine, le traitement s’arrête avec un message clair et son audio temporaire est effacé ; l’enregistrement de l’historique passe avant l’audio temporaire.
- Au-delà de 2 h, les voix sont assemblées par tranches d’environ 30 min puis reliées entre elles, et le résultat s’affiche par pages de 300 tours.

## Découpe

- `/decoupe` affiche la forme d’onde d’un audio avec un axe temporel, un zoom, un défilement et la lecture. Les coupes se placent au toucher ou au glisser, en saisissant un temps, en N parties égales ou toutes les X secondes.
- `/api/decoupe` reçoit le fichier en tranches de 192 Kio. ffmpeg calcule la forme d’onde et les coupes par étapes courtes ; chaque morceau revient en tranches de 192 Kio au plus. Aucun décodage Web Audio : la lecture passe par un élément `<audio>`, avec des extraits MP3 du serveur si le navigateur ne lit pas le format.
- L’export garde le format d’origine quand c’est possible (MP3, M4A, OGG, Opus, WEBM, WAV, FLAC, AIFF, CAF, WMA), sinon MP3 ou WAV. « Tout exporter » produit une archive ZIP. Le navigateur garde au plus 256 Mio d’exports sur téléphone et tablette (2 Gio sur ordinateur) ; les conversions sont ajustées pour tenir dans cette limite. Un morceau de plus de 32 Mio est récupéré pendant sa découpe, par tranches d’environ 16 Mio aussitôt effacées de la base. Un morceau de plus de 256 Mio tiré d’un gros fichier est lu directement (MP3) ou construit par fenêtres (AAC, FLAC, WAV, MP3).
- « Importer ce morceau » envoie le morceau vers `/mobile`, `/ipad` ou `/desktop`, où il suit l’import habituel, étape des personnes présentes comprise.
- Mêmes limites que l’import : 6 h et 256 Mio envoyés. Un WAV PCM plus lourd (jusqu’à 4 Gio) est réduit en mono pendant l’envoi. Jusqu’à 2000 morceaux, affichés par pages de 200.

## Limites

| Limite | Valeur | Raison |
|--------|--------|--------|
| Audio temporaire en base | 512 Mio pour tous les traitements en cours | L’hébergeur ne publie pas la capacité de la base : 1 Gio supposé, ou la limite annoncée par la base (`neon.max_cluster_size`). Un quart reste réservé à l’historique. |
| Durée d’un enregistrement | 6 h | L’audio préparé occupe 28 Mio par heure dans ce budget ; la page ouverte pilote tout l’import, environ 10 min par heure d’audio. |
| Audio envoyé | 256 Mio (4 Gio pour un WAV PCM) | Un fichier de cette taille et 6 h d’audio préparé tiennent ensemble dans le budget ; 4 Gio est le maximum d’un en-tête WAV. |
| Export de `/decoupe` | 2 Gio sur ordinateur, 256 Mio sur téléphone et tablette | En-têtes WAV et ZIP ; mémoire d’un onglet iOS Safari. |
| Morceaux dans `/decoupe` | 2000 | Chaque morceau demande ses propres requêtes. |
| Personnes présentes ou nombre choisi | 1 à 20 | Au-delà de 6 voix dans un même passage de 45 s, le rapprochement des voix perd en fiabilité. |
| Vocabulaire | 4000 caractères, 200 termes de 100 caractères | Mots-clés acceptés par le modèle de transcription. |
| Entrée d’historique | 32 Mio, nombre d’entrées illimité | Une heure de parole pèse environ 0,5 Mio. |
| Requête | 512 Kio et 24 s | Passerelle d’hébergement ; contournée par des tranches de 192 Kio et des étapes courtes. |
| Appel OpenAI | 45 s d’audio, 4 références de voix | Taille et durée acceptées par le modèle ; contourné par des appels successifs. |
| Débit par utilisateur | 1500 tranches, 300 appels, 400 étapes de découpe, 3000 échanges de découpe et 600 requêtes d’historique par minute | Protection du service ; le navigateur attend et reprend. |

## Historique

- Chaque import réussi est enregistré dans la table Postgres `diarization_history`, propre à l’utilisateur connecté : titre, date de début, moteur, locuteurs, segments horodatés, durée et narration Markdown.
- Les renommages de locuteurs et les modifications du Markdown sont enregistrés automatiquement.
- L’historique s’affiche sur `/`, `/mobile`, `/ipad` et `/desktop`. On peut y rouvrir ou supprimer une diarisation.
- `/api/history` transfère les entrées par morceaux sous la limite de la passerelle. Les tables `audio_stage_*` restent temporaires.

## Live

**https://interlocuteurs.apps.grok.bot** — app privée Cursor (chip `…2026-12-30e`).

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
