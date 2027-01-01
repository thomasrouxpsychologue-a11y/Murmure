import assert from "node:assert/strict";
import { test } from "node:test";
import { autoCutProposal, splitSessions } from "../src/lib/session-parts.ts";
import { parseNotes } from "../src/lib/notes-format.ts";

const meeting = (title, date, speakers) => `# ${title}

**Date** : ${date}

**Durée** : 42 min

**Locuteurs** : ${speakers.map((s) => s[0]).join(", ")}

## Diarisation

${speakers.map(([name, line]) => `### ${name}\n\n${line}\n`).join("\n")}`;

const REUNION_A = meeting("Réunion équipe", "lundi 1er décembre 2026 à 10:00", [
  ["Camille", "On ouvre la réunion équipe. Le planning de décembre est trop serré."],
  ["Julien", "Je propose de décaler l’atelier du jeudi."],
  ["Camille", "D’accord, on acte le report."],
]);

const REUNION_B = meeting("Réunion budget", "mardi 2 décembre 2026 à 14:00", [
  ["Nora", "Passons au budget. Il reste douze mille euros."],
  ["Marc", "On peut financer la formation, pas le mobilier."],
  ["Nora", "Décision : formation oui, mobilier plus tard."],
]);

test("une seule diarisation Interlocuteurs reste une partie", () => {
  const r = splitSessions(REUNION_A);
  assert.equal(r.multiple, false);
  assert.equal(r.parts.length, 1);
  assert.match(r.parts[0].text, /planning de décembre/);
});

test("deux exports Interlocuteurs collés donnent deux réunions", () => {
  const r = splitSessions(`${REUNION_A}\n${REUNION_B}`);
  assert.equal(r.multiple, true);
  assert.equal(r.parts.length, 2);
  assert.equal(r.parts[0].title, "Réunion équipe");
  assert.equal(r.parts[1].title, "Réunion budget");
  assert.match(r.parts[0].text, /Camille/);
  assert.doesNotMatch(r.parts[0].text, /Nora/);
  assert.match(r.parts[1].text, /Nora/);
  assert.doesNotMatch(r.parts[1].text, /Camille/);
  assert.deepEqual(
    parseNotes(r.parts[0].text).speakers.map((s) => s.label),
    ["Camille", "Julien"],
  );
  assert.deepEqual(
    parseNotes(r.parts[1].text).speakers.map((s) => s.label),
    ["Nora", "Marc"],
  );
});

test("un séparateur et deux titres de séance découpent", () => {
  const text = `Séance 12
Camille : Bonjour, comment s’est passée la semaine ?
Patient : J’ai beaucoup pensé au travail, et à la dispute de mardi.
Camille : On peut reprendre ça.

---

Séance 13
Camille : On reprend aujourd’hui sur le sommeil.
Patient : Les nuits sont plus calmes depuis jeudi.
Camille : Qu’est-ce qui a aidé ?
`;
  const r = splitSessions(text);
  assert.equal(r.multiple, true);
  assert.equal(r.parts.length, 2);
  assert.match(r.parts[0].title, /Séance 12/);
  assert.match(r.parts[1].title, /Séance 13/);
  assert.match(r.parts[0].transcript, /dispute de mardi/);
  assert.doesNotMatch(r.parts[0].transcript, /sommeil/);
});

test("les sections d’une même réunion ne découpent pas", () => {
  const text = `# Réunion

## Diarisation

## Budget

### Locuteur 1

Le budget tient.

### Locuteur 2

Oui.

## Planning

### Locuteur 1

On garde jeudi.

### Locuteur 2

Parfait.
`;
  const r = splitSessions(text);
  assert.equal(r.multiple, false);
  assert.equal(r.parts.length, 1);
});

test("deux réunions aplaties, sans titres Markdown, se séparent", () => {
  const text = `Réunion équipe
Date : lundi 1er décembre 2026 à 10:00
Durée : 42 min
Locuteurs : Camille, Julien
Diarisation
Camille : On ouvre la réunion équipe. Le planning de décembre est trop serré.
Julien : Je propose de décaler l’atelier du jeudi.
Camille : D’accord, on acte le report.

Réunion budget
Date : mardi 2 décembre 2026 à 14:00
Durée : 38 min
Locuteurs : Nora, Marc
Diarisation
Nora : Passons au budget. Il reste douze mille euros.
Marc : On peut financer la formation, pas le mobilier.
Nora : Décision : formation oui, mobilier plus tard.
`;
  const r = splitSessions(text);
  assert.equal(r.multiple, true);
  assert.equal(r.parts.length, 2);
  assert.match(r.parts[0].title, /Réunion équipe/);
  assert.match(r.parts[1].title, /Réunion budget/);
  assert.doesNotMatch(r.parts[0].transcript, /douze mille/);
});

test("deux séances sans titre se séparent d’après le contenu", () => {
  const text = `### Camille

Bonjour, comment s’est passée la semaine ? J’aimerais reprendre le travail et la dispute de mardi, avec ce qui s’est passé ensuite à la maison.

### Patient

J’ai beaucoup pensé au travail, et à la dispute de mardi. Le soir j’étais plus calme, le sommeil a été un peu meilleur.

### Camille

On s’arrête là pour aujourd’hui. À la semaine prochaine.

### Patient

Au revoir, merci.

### Camille

Bonjour, on reprend aujourd’hui sur le sommeil. Les nuits ont-elles été plus calmes depuis jeudi, et qu’est-ce qui a aidé ?

### Patient

Les nuits sont plus calmes depuis jeudi. J’ai gardé le même horaire, et la dispute n’est plus revenue.

### Camille

Qu’est-ce qui a aidé, concrètement, dans ces soirs plus calmes ?
`;
  const r = splitSessions(text);
  assert.equal(r.multiple, true);
  assert.equal(r.parts.length, 2);
  assert.match(r.parts[0].transcript, /dispute de mardi/);
  assert.doesNotMatch(r.parts[0].transcript, /on reprend aujourd’hui sur le sommeil/);
  assert.match(r.parts[1].transcript, /sommeil/);
  const proposal = autoCutProposal(text);
  assert.equal(proposal.multiple, true);
  assert.equal(proposal.partCount, 2);
  assert.match(proposal.message, /2 parties trouvées/);
});

test("un au revoir puis un bonjour au milieu d’un tour séparent deux séances", () => {
  const text = `### Camille

Bonjour, comment s’est passée la semaine ? On reprend le travail et la dispute de mardi, avec ce qui s’est passé ensuite à la maison. Au revoir, à bientôt. Bonjour, on reprend aujourd’hui sur le sommeil. Les nuits ont-elles été plus calmes depuis jeudi, et qu’est-ce qui a aidé ?

### Patient

Les nuits sont plus calmes depuis jeudi. J’ai gardé le même horaire, et la dispute n’est plus revenue. Qu’est-ce qui a aidé, concrètement, dans ces soirs plus calmes ?
`;
  const r = splitSessions(text);
  assert.equal(r.multiple, true);
  assert.equal(r.parts.length, 2);
  assert.match(r.parts[0].transcript, /dispute de mardi/);
  assert.match(r.parts[0].transcript, /Au revoir/);
  assert.doesNotMatch(r.parts[0].transcript, /on reprend aujourd’hui sur le sommeil/);
  assert.match(r.parts[1].transcript, /Bonjour, on reprend aujourd’hui sur le sommeil/);
  assert.doesNotMatch(r.parts[1].transcript, /dispute de mardi/);
});

test("une seule séance qui se termine par un au revoir reste une partie", () => {
  const text = `### Camille

Bonjour, comment s’est passée la semaine ? On reprend le travail et la dispute de mardi.

### Patient

J’ai beaucoup pensé au travail, et à la dispute de mardi. Le soir j’étais plus calme.

### Camille

On s’arrête là pour aujourd’hui. À la semaine prochaine.

### Patient

Au revoir, merci.
`;
  const r = splitSessions(text);
  assert.equal(r.multiple, false);
  assert.equal(r.parts.length, 1);
  const proposal = autoCutProposal(text);
  assert.equal(proposal.multiple, false);
  assert.match(proposal.message, /une seule partie/);
});

test("un changement de noms ou de prénoms sépare deux séances", () => {
  const text = `### Camille

On reprend le travail de la semaine et la dispute de mardi soir à la maison, avec ce qui s’est passé ensuite.

### Léa

J’ai beaucoup pensé au travail, et à la dispute de mardi. Le soir j’étais plus calme, le sommeil a été un peu meilleur.

### Camille

On peut revenir sur ce qui s’est passé ensuite, concrètement, dans ces soirs plus calmes.

### Nora

Passons au budget de l’équipe. Il reste douze mille euros pour l’année, et le planning est déjà serré.

### Marc

On peut financer la formation, pas le mobilier du bureau. Il faudra le reporter au trimestre suivant.

### Nora

Décision : formation oui, mobilier plus tard cette année, et on garde le calendrier actuel.
`;
  const r = splitSessions(text);
  assert.equal(r.multiple, true);
  assert.equal(r.parts.length, 2);
  assert.match(r.parts[0].transcript, /Camille/);
  assert.match(r.parts[0].transcript, /Léa/);
  assert.doesNotMatch(r.parts[0].transcript, /Nora/);
  assert.doesNotMatch(r.parts[0].transcript, /Marc/);
  assert.match(r.parts[1].transcript, /Nora/);
  assert.match(r.parts[1].transcript, /Marc/);
  assert.doesNotMatch(r.parts[1].transcript, /dispute de mardi/);
  const proposal = autoCutProposal(text);
  assert.equal(proposal.multiple, true);
  assert.equal(proposal.partCount, 2);
});

test("un prénom partagé ne sépare pas deux séances à lui seul", () => {
  const text = `### Camille Roux

On reprend le travail de la semaine et la dispute de mardi soir à la maison.

### Léa

J’ai beaucoup pensé au travail, et à la dispute de mardi. Le soir j’étais plus calme.

### Camille

On peut revenir sur ce qui s’est passé ensuite dans ces soirs plus calmes.

### Léa Martin

Les nuits sont plus calmes depuis jeudi. J’ai gardé le même horaire.
`;
  const r = splitSessions(text);
  assert.equal(r.multiple, false);
  assert.equal(r.parts.length, 1);
});

test("un changement de locuteurs seul dans le même fil ne suffit pas sans rupture", () => {
  const text = `### Alice

Premier point, on parle du calendrier pendant un long moment ici.

### Bruno

Je suis d’accord avec le calendrier proposé ce matin.

### Alice

On passe au point suivant, toujours dans cette réunion.

### Bruno

Très bien, je note les dates retenues pour janvier.
`;
  const r = splitSessions(text);
  assert.equal(r.multiple, false);
});
