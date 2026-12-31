import assert from "node:assert/strict";
import { test } from "node:test";
import { reportHoldsDiarization, reportWritingSource, withFullDiarization } from "../src/lib/report-full.ts";
import { getReportTemplate } from "../src/lib/report-templates.ts";

const SOURCE = `### Camille

Le code secret du début est ALPHA-DEBUT.

### Julien

Au milieu, on parle du budget ATELIER-MILIEU.

### Camille

Pour finir, le rendez-vous OMEGA-FIN est confirmé.
`;

const SHORT = {
  seance: `# Compte rendu de séance

## Date

Non précisé dans le texte

## Numéro de séance

Non précisé dans le texte

## Sujets abordés

- Budget

## Analyse clinique

- Synthèse courte.

## Hypothèses

- À suivre

## Pour la prochaine séance

- Revoir le budget
`,
  reunion: `# Compte rendu de réunion

## Présents

- Camille
- Julien

## Sujets abordés

- Budget

## Discussion

La réunion a porté sur le budget.

## Décisions

- Rendez-vous confirmé

## En attentes

- Rien

## Sujets à aborder pour la fois d’après

- Suite
`,
  dipole: `# Compte rendu de dipôle

## Résumé

- Échange sur le budget.

## Les décisions

- Rendez-vous confirmé
`,
};

test("a shortened compte rendu receives every diarized passage", () => {
  for (const kind of ["seance", "reunion", "dipole"]) {
    const before = SHORT[kind];
    assert.equal(reportHoldsDiarization(before, SOURCE), false);
    const after = withFullDiarization(before, SOURCE, kind);
    assert.equal(reportHoldsDiarization(after, SOURCE), true);
    for (const mark of ["ALPHA-DEBUT", "ATELIER-MILIEU", "OMEGA-FIN"]) {
      assert.ok(after.includes(mark), `${kind} keeps ${mark}`);
    }
    const sections = getReportTemplate(kind).sections;
    assert.deepEqual([...after.matchAll(/^## (.+)$/gm)].map((m) => m[1]), sections);
    assert.equal(withFullDiarization(after, SOURCE, kind), after);
  }
});

test("the writing source prefers the diarized Markdown", () => {
  assert.equal(reportWritingSource("plain", "### Camille\n\nBonjour."), "### Camille\n\nBonjour.");
  assert.equal(reportWritingSource("plain", "  "), "plain");
});
