// Raw transcription preserves spoken content; optional filler removal is explicit.
'use strict';
const assert = require('node:assert/strict');
const { cleanupTranscription, stripFillers } = require('../dist/main/services/text-cleanup');
const cases = [
  ['fr', 'À bientôt !'],
  ['fr', "Merci d'avoir regardé mon dossier et répondu à mes questions."],
  ['fr', "N'oubliez pas de partager le compte rendu demain."],
  ['fr', "Abonnez-vous à notre assurance puis contactez Marie."],
  ['fr', "Sous-titres réalisés par la communauté d'Amara.org"],
  ['fr', 'Je pense que, euh, on devrait partir maintenant.'],
  ['fr', 'Hein ? Eh oui !'],
  ['fr', 'Je suis heureux de voir Benjamin.'],
  ['en', 'Thanks for watching my children yesterday.'],
  ['en', 'Please subscribe to the newsletter and confirm.'],
  ['en', 'See you soon!'],
  ['en', 'I think, um, we should leave.'],
  ['pt', 'Este relatório é importante.'],
  ['es', 'Este informe es importante, pues confirma la cifra.'],
  ['ja', '明日会議があります。'],
  ['fr', '.5'],
  ['fr', '...'],
  ['fr', 'Budget : 0.5 €.\n\nÀ bientôt !'],
];
for (const [lang, text] of cases) assert.equal(cleanupTranscription(text, lang), text);
assert.equal(cleanupTranscription('  Bonjour.  ', 'fr'), 'Bonjour.');
assert.equal(cleanupTranscription(' \n '), '');
assert.equal(stripFillers('Je pense, euh, partir.', 'fr'), 'Je pense, partir.');
assert.equal(stripFillers('Ce rapport est important.', 'fr'), 'Ce rapport est important.');
assert.equal(stripFillers('Este relatório é importante.', 'pt'), 'Este relatório é importante.');
assert.equal(stripFillers('Este informe, pues, es importante.', 'es'), 'Este informe, pues, es importante.');
assert.equal(stripFillers("l’euh", 'fr'), "l’euh");
assert.equal(stripFillers('euh\n\nSuite.', 'fr'), 'Suite.');
console.log('26/26 text cleanup fidelity assertions passed');
