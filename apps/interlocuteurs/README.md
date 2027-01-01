# Interlocuteurs

**Diarisation seule** : import **Plaud** (MP3/WAV/…) → narration texte. Pas de résumé ici — utilisez **Murmure**. Pas d’enregistrement micro.

Sur `/mobile`, `/ipad` et `/desktop`, **Connecter Plaud** ouvre la connexion officielle Plaud. L’app liste ensuite les enregistrements du compte ; Thomas coche ceux à traiter. Rien n’est importé tant que la sélection n’est pas validée. L’import manuel d’un fichier reste en place. **Paramètres** (`/parametres`) permet aussi de relier ou de déconnecter le compte Plaud. La synchronisation cloud Plaud doit être active. Aucun secret Plaud n’est demandé : la connexion se fait avec le compte Plaud.

## Surfaces

| URL | Moteur | Usage |
|-----|--------|--------|
| `/` | — | Choix Téléphone / Ordinateur |
| `/parametres` | — | Relier ou déconnecter le compte Plaud |
| `/mobile` | **OpenAI seul** | Import Plaud → narration — aucun bruit sidecar |
| `/ipad` | **OpenAI seul** | Mise en page large et tactile : deux colonnes en paysage, une en portrait |
| `/decoupe` | ffmpeg (serveur) | Découpe d’un audio sur sa forme d’onde, sur téléphone, iPad et ordinateur |
| `/desktop` | **pyannote (UI)** + OpenAI secours | Choix moteur + champs `DIARIZE_PRECISION_URL` / `DIARIZE_PRECISION_TOKEN` |

## Personnes présentes

- Après le choix du fichier, ou « Importer ce morceau » depuis `/decoupe`, une étape demande les noms des personnes présentes et propose un nombre de personnes (1 à 20), estimé sur le serveur à partir des voix entendues, sans décodage Web Audio. On peut changer ce nombre, puis le valider. « Passer cette étape » lance l’import sans aucune indication.
- Après une diarisation, Interlocuteurs sépare les séances d’après les mots de début (bonjour, bonsoir) et de fin (au revoir, à bientôt, bonne journée), y compris au milieu d’un tour, et permet de couper avant un tour. On peut déplacer, ajouter ou retirer une coupe, ou indiquer le nombre de parties voulu. « Redécouper l’audio selon ces parties » produit un fichier audio par partie, aux temps de la diarisation. Chaque fichier se reprend avec le nombre exact d’interlocuteurs de cette partie. « Refaire la diarisation » relance l’analyse sur le même enregistrement, sans revenir au choix d’un autre fichier. L’enregistrement d’origine reste sur l’appareil ; s’il n’y est plus, on le choisit à nouveau. Murmure ne traite pas cet audio.
- La proposition compte les groupes de voix assez distinctes dans de courts extraits de l’enregistrement. Si ce repérage échoue, l’étape le dit et le nombre doit être choisi avant de valider.
- Après validation, la diarisation s’en tient à ce nombre : les voix en trop sont regroupées, et s’il en manque le résultat est ramené à ce compte. Le nombre limite aussi les références de voix. Deux noms ou plus valent ce nombre ; un nom seul ne le fixe pas.
- Les noms rejoignent le vocabulaire de transcription. Une voix reçoit un nom quand les paroles le montrent : présentation, interpellation suivie d’une réponse, ou élimination quand tout le monde est listé. Sinon elle reste « Locuteur N » et les noms libres sont proposés dans le résultat.
- L’option « Noms donnés dans l’ordre de prise de parole » attribue les noms dans cet ordre.
- La dernière liste est gardée sur l’appareil et peut être reprise ou oubliée.

## File d’attente

- Sur `/mobile`, `/ipad` et `/desktop`, on peut choisir ou déposer autant de fichiers que l’on veut, et en ajouter d’autres pendant le traitement. Un fichier choisi seul suit le parcours habituel ; « Ajouter d’autres fichiers » le place dans la file d’attente.
- L’étape des personnes présentes et le vocabulaire valent pour tous les fichiers choisis ensemble. Les fichiers ajoutés ensuite, même pendant le traitement, ont leur propre étape des personnes présentes ; le fichier en cours continue pendant ce temps.
- Les fichiers sont traités un par un, dans l’ordre, par le même chemin qu’un import seul. Chaque résultat rejoint l’historique.
- En attendant leur tour, les fichiers restent sur l’appareil, copiés dans IndexedDB, et n’occupent aucune place sur le serveur. Après un rechargement, une liste en cours reprend toute seule ; une liste mise en pause, arrêtée par des échecs ou laissée plus de 13 h attend « Reprendre la file d’attente ».
- Quand le stockage de l’appareil est plein ou indisponible, les fichiers suivants restent en attente sans copie : un message demande de garder la page ouverte, et chaque fichier est lu seulement à son tour, sans limite de taille propre à la file d’attente.
- Quand l’espace temporaire du serveur ou la base est plein, un message l’indique, les fichiers restent en attente et un nouvel essai part tout seul (après 30 s, puis jusqu’à toutes les 5 min). Un fichier seul refusé pour cette raison rejoint aussi la file d’attente.
- Un fichier en échec n’arrête pas les suivants, sauf après trois échecs de suite. Une coupure, une session expirée, des crédits épuisés ou un résultat non enregistré mettent la liste en pause.

## Pipeline anti-502

- Tous les formats, téléphone et ordinateur : le fichier est envoyé en tranches de 192 Kio (`phase=stage`) stockées en SQL. Aucun décodage Web Audio.
- Les tranches partent une par une sur Safari et 4 en parallèle ailleurs, puis une par une au moindre incident.
- Un WAV PCM est réduit en 16 kHz mono tranche par tranche avant l’envoi ; dès qu’il dépasse une tranche il part en ADPCM 4 bits (8 Ko/s), ce qui divise les envois par quatre et permet 8 h d’enregistrement.
- `phase=run` prépare l’audio par tranches de 5 min enchaînées tant que la requête reste courte : ffmpeg décode une fenêtre et la stocke en ADPCM. Un WAV déjà en 16 kHz mono est lu directement.

- `phase=part` décode une fenêtre d’au plus 45 s (chevauchement 2 s) en PCM 16 kHz et lance trois appels OpenAI en parallèle ; le résultat est mis en cache, donc un nouvel essai est sans risque.
- `phase=refs` choisit sur le serveur, avant toute transcription, un court extrait de chaque voix principale. Tous les appels peuvent alors partir ensemble avec les mêmes références de voix.
- Le découpage vise la durée totale la plus courte, sur `/mobile`, `/ipad` et `/desktop` : 4 appels en parallèle, d’environ 26 s au plus, répartis pour occuper toutes les voies. Quand OpenAI ralentit, les appels raccourcissent ; après un 429 ou une erreur de passerelle, moins d’appels partent en même temps. Un appel trop lent est aussitôt redécoupé, sans être répété tel quel. La réponse est lue en flux : le début déjà reçu est conservé et l’appel suivant reprend à cet endroit.
- Des crédits OpenAI épuisés arrêtent l’import immédiatement, avec un message qui le dit. La progression est gardée et « Reprendre l’import » continue une fois les crédits ajoutés.
- Un échec définitif arrête les requêtes en cours et affiche l’étape et son statut, par exemple `[transcription 3/6 · HTTP 500]`.
- Le build échoue si le binaire ffmpeg embarqué manque.
- `phase=done` libère l’import, une fois le résultat enregistré dans l’historique.
- Au-delà de 128 Mio, le navigateur lit chaque tranche au moment de l’envoyer (sur Safari, depuis une copie temporaire dans IndexedDB) et ffmpeg lit le fichier directement dans la base, par un serveur HTTP local à l’instance. Si l’hôte bloque ce serveur local, ffmpeg passe par des fichiers temporaires : le passage utile seulement pour un MP3 ou un AAC brut, le fichier entier sinon, avec un message clair quand le disque temporaire manque.
- Un MP3 ou un AAC brut de plus de 256 Mio est envoyé par portions de 32 Mio et converti au fur et à mesure ; chaque portion convertie est aussitôt effacée de la base, qui n’en garde jamais plus de 96 Mio.
- Tout l’audio temporaire (imports, sessions de découpe et exports de tous les utilisateurs) partage 512 Mio dans la base, qui garde aussi l’historique. Les sessions inactives cèdent leur place en premier. Quand la place manque ou que la base est pleine, le traitement s’arrête avec un message clair et son audio temporaire est effacé ; l’enregistrement de l’historique passe avant l’audio temporaire.
- Au-delà de 2 h, les voix sont assemblées par tranches d’environ 30 min puis reliées entre elles, et le résultat s’affiche par pages de 300 tours.

## Reprise d’un import

- La progression (tranches reçues, audio converti, passages transcrits) reste sur le serveur, propre à l’utilisateur. Le navigateur ne garde qu’une référence dans `localStorage`.
- Écran verrouillé ou page en arrière-plan : les requêtes coupées ne comptent pas comme des échecs et l’import reprend au retour. Pendant l’import, la page demande à garder l’écran allumé quand le navigateur le permet.
- Onglet fermé ou rechargé : à la réouverture, `phase=resume` renvoie l’état de l’import puis les passages terminés par pages de 256 Kio au plus. Seul ce qui manque est envoyé ou transcrit. Si l’envoi n’était pas fini, il continue depuis une copie temporaire dans IndexedDB, ou quand le même fichier est choisi à nouveau.
- Une coupure réseau met l’import en pause ; il reprend au retour sur la page ou de la connexion. Un seul onglet pilote un import donné. « Abandonner » efface sa progression.
- « Arrêter » est visible dès qu’un import, la file d’attente ou Découpe travaille, sur `/mobile`, `/ipad` et `/desktop`. L’arrêt prend effet tout de suite, y compris pendant l’envoi, la conversion et la transcription. Les fichiers déjà terminés restent dans l’historique. Le fichier arrêté peut être repris ou abandonné. Les autres fichiers restent dans la liste pour être relancés.
- Un import inactif est gardé 12 h, sauf si sa place est nécessaire à un autre traitement.

## Découpe

- `/decoupe` affiche la forme d’onde d’un audio avec un axe temporel, un zoom, un défilement et la lecture. Les coupes se placent au toucher ou au glisser, en saisissant un temps, un début et une fin, en N parties égales ou toutes les X secondes. Un morceau déjà coupé peut être supprimé de la liste.
- `/api/decoupe` reçoit le fichier en tranches de 192 Kio. ffmpeg calcule la forme d’onde et les coupes par étapes courtes ; chaque morceau revient en tranches de 192 Kio au plus. Aucun décodage Web Audio : la lecture passe par un élément `<audio>`, avec des extraits MP3 du serveur si le navigateur ne lit pas le format.
- L’export garde le format d’origine quand c’est possible (MP3, M4A, OGG, Opus, WEBM, WAV, FLAC, AIFF, CAF, WMA), sinon MP3 ou WAV. « Tout exporter » produit une archive ZIP. Le navigateur garde au plus 256 Mio d’exports sur téléphone et tablette (2 Gio sur ordinateur) ; les conversions sont ajustées pour tenir dans cette limite. Un morceau de plus de 32 Mio est récupéré pendant sa découpe, par tranches d’environ 16 Mio aussitôt effacées de la base. Un morceau de plus de 256 Mio tiré d’un gros fichier est lu directement (MP3) ou construit par fenêtres (AAC, FLAC, WAV, MP3).
- « Importer ce morceau » envoie le morceau vers `/mobile`, `/ipad` ou `/desktop`, où il suit l’import habituel, étape des personnes présentes comprise, ou rejoint la file d’attente s’il y en a une. « Importer les N morceaux » place tous les morceaux dans la file d’attente, chacun copié sur l’appareil dès qu’il est découpé.
- La découpe d’après une diarisation réutilise ce même outil serveur : les temps viennent des parties du texte, pas d’un placement à la main sur la forme d’onde.
- Jusqu’à 8 h et 256 Mio envoyés (environ 74 kbit/s sur 8 h) : le fichier est gardé entier dans la base. Un WAV PCM plus lourd (jusqu’à 4 Gio) est réduit en mono pendant l’envoi. Jusqu’à 2000 morceaux, affichés par pages de 200.

## Limites

| Limite | Valeur | Raison |
|--------|--------|--------|
| Audio temporaire en base | 512 Mio pour tous les traitements en cours | L’hébergeur ne publie pas la capacité de la base : 1 Gio supposé, ou la limite annoncée par la base (`neon.max_cluster_size`). Un quart reste réservé à l’historique. |
| Durée d’un enregistrement | 8 h | L’audio préparé occupe 28 Mio par heure dans ce budget, soit 221 Mio pour 8 h ; la page ouverte pilote tout l’import, environ 10 min par heure d’audio. |
| MP3 ou AAC brut importé | 1,25 Gio | Couvre 8 h jusqu’à environ 370 kbit/s, donc les 256 kbit/s annoncés par Plaud (879 Mio) et le maximum du MP3, 320 kbit/s (1,1 Gio). |
| Autres formats et `/decoupe` | 256 Mio envoyés (4 Gio pour un WAV PCM) | Le fichier gardé entier et 8 h d’audio préparé tiennent ensemble dans le budget ; 4 Gio est le maximum d’un en-tête WAV. |
| Fichiers en attente | Illimité | Les fichiers attendent sur l’appareil et sont traités un par un. |
| Imports ouverts par utilisateur | Aucun nombre fixe | Seul le budget d’audio temporaire de 512 Mio les limite ; chaque import y compte 256 Kio en plus de son audio. Les imports abandonnés cèdent leur place ou expirent après 12 h ; quand il est plein, la file d’attente patiente. |
| Export de `/decoupe` | 2 Gio sur ordinateur, 256 Mio sur téléphone et tablette | En-têtes WAV et ZIP ; mémoire d’un onglet iOS Safari. |
| Morceaux dans `/decoupe` | 2000 | Chaque morceau demande ses propres requêtes. |
| Personnes présentes ou nombre choisi | 1 à 20 | Au-delà de 6 voix dans un même passage de 45 s, le rapprochement des voix perd en fiabilité. |
| Vocabulaire | 4000 caractères, 200 termes de 100 caractères | Mots-clés acceptés par le modèle de transcription. |
| Entrée d’historique | 32 Mio, nombre d’entrées illimité | Une heure de parole pèse environ 0,5 Mio. |
| Requête | 512 Kio et 24 s | Passerelle d’hébergement ; contournée par des tranches de 192 Kio et des étapes courtes. |
| Appel OpenAI | 45 s d’audio, 4 références de voix | Taille et durée acceptées par le modèle ; contourné par des appels successifs. |
| Débit par utilisateur | 1500 tranches, 300 appels, 600 requêtes de reprise, 400 étapes de découpe, 3000 échanges de découpe et 600 requêtes d’historique par minute | Protection du service ; le navigateur attend et reprend. |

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

**https://interlocuteurs.apps.grok.bot** — app privée Cursor (chip `…2027-01-01a`).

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
