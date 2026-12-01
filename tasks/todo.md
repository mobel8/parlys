# Audit du 21 octobre 2026 : Electron, fidélité et fluidité

- [x] Vérifier l'intégrité, le support et les dépendances du runtime Electron utilisé.
- [x] Reproduire et corriger les pertes de texte, hallucinations et erreurs de traitement.
- [x] Vérifier la capture, les fins de phrases, les annulations et la spéculation.
- [x] Vérifier la cohérence des langues, du presse-papiers et de l'historique.
- [x] Compiler et exécuter les régressions ainsi que des essais Electron isolés.
- [x] Valider les insertions partielles et les phrases d'interprétation concurrentes.
- [x] Adopter le runtime préparé après sortie normale et vérifier la relance utilisateur.
- [x] Consigner les résultats mesurés, les limites et les actions restantes.

Les tests utilisent un profil isolé. Après la fermeture volontaire de Parlys par
l'utilisateur, la mise à jour a été appliquée et son profil habituel relancé.

## Résultats vérifiés

- Electron initial 33.4.11 : 73 fichiers comparés à l'archive officielle,
  aucun absent ni modifié (`_audit/runtime-integrity.json`). Version hors
  support depuis le 28 avril 2025 ; remplacement 43.8.3 installé et vérifié.
- Electron 43.8.3 : essai réel du sandbox/preload/IPC, de Koffi et de WebAudio.
  Essai React + faux micro PCM : capture, historique, rejet du silence et
  reprise après suspension validés (`scripts/test-electron-capture.cjs`).
- Conservation du texte brut, y compris noms du prompt, répétitions voulues,
  « Merci d'avoir regardé mon dossier » et « À bientôt ». Les décisions de
  rejet utilisent la parole et les indices acoustiques, pas une liste de mots.
- Archives PCM : début conservé après 300 secondes ; arrêt explicite avant
  700 secondes pour respecter la limite de transport audio. La géométrie
  transmise au filtre n'est plus ramenée artificiellement à 600 secondes.
- Protection des commits spéculatifs contre doublons, changement de réglages,
  nouvelle dictée et validation par une autre fenêtre ; langue automatique
  réellement automatique à chaque phrase.
- Erreurs réseau et réponses LLM tronquées signalées ; annulations immédiates ;
  préchauffage dédupliqué et limité ; dictionnaire conservant littéralement `$`.
- Historique sauvegardé avant accusé de réussite, après insertion ; fichier
  existant protégé si sa lecture ou sa sauvegarde de secours échoue ; une
  transcription vide ne vide plus le presse-papiers.
- Mise à niveau des dépendances : audit de production à zéro ; huit avis
  modérés restent dans les outils de packaging electron-builder ; aucune
  correction compatible n'a été validée pendant cet audit. Aucun avis haut
  ou critique dans le lockfile installé (`_audit/npm-audit-before.json`,
  `_audit/npm-audit-after.json`).

### Mesure de fidélité réelle (Groq, voix synthétique connue)

| Durée audio | Erreurs lexicales normalisées après correction | Traitement |
| --- | --- | --- |
| 9,40 s | 0 / 16 mots | 950 ms |
| 50,23 s | 0 / 84 mots | 1 647 ms |
| 165,59 s | 0 / 288 mots, 26 / 26 phrases | 5 129 ms |

La dernière fixture produisait 16 erreurs / 288 mots avant découpage sur
pauses calmes. Le modèle plus lourd n'améliorait pas ces essais ; le choix
persisté `whisper-large-v3-turbo` reste intact. Chaque échantillon PCM est
conservé exactement une fois, avec deux envois simultanés maximum.

Rapports : `_audit-transcription/benchmark-*.json`. Reproduction :
`scripts/generate-transcription-fixtures.ps1`, puis
`node scripts/benchmark-transcription.js --live` (appels Groq explicites).
Les résultats normalisent accents, ponctuation et chiffres ; ils ne
garantissent pas zéro erreur sur toute voix, tout micro ou tout bruit.
Les résultats historiques de `speech_fr.wav` dont la référence était
incomplète ne sont pas utilisés comme preuve de fidélité.

### Installation et validation finales

Validation finale : `npm run build` réussi ; `npm test` réussi (52 tests
déclarés par le runner, avec les assertions détaillées des scripts existants).
Les 20 scénarios audio, 16 d'insertion, 17 IPC et 8 de file d'interprétation
passent notamment. L'interprétation continue ne remplace plus une phrase
précédente encore en cours ; l'insertion partielle ne déclenche plus de
nouvel essai automatique, et une cible disparue/refusée est signalée.

Essai bout en bout supplémentaire : Electron 43.8.3, capture Chromium d'un
WAV synthétique connu, vrai Groq et historique du profil isolé. Les 16 mots
normalisés sont conservés ; traitement après capture 511 ms. Diagnostic :
`C:\Users\moi\AppData\Local\Temp\parlys-capture-test-DpGFGA\runtime.log`.
Le matériel micro réel de l'utilisateur n'a pas été enregistré pour ces essais.

Après fermeture volontaire de Parlys, `npm run runtime:apply -- --wait`
a vérifié les empreintes et installé Electron 43.8.3 avec ses dépendances.
L'installation précédente est conservée dans
`_audit/node_modules-before-1792597919591` ; le reçu est
`_audit/runtime-update-Y74966/applied.json`.

Sur les dépendances effectivement installées : build réussi, 52 tests réussis
sans échec ni exclusion, et `npm run test:runtime` réussi (Electron 43.8.3,
Chromium 150.0.7871.250, Node 24.22.0, Koffi 2.16.0, sandbox et WebAudio).
Parlys relancé depuis `node_modules/electron/dist/electron.exe` : PID 10332,
version 43.8.3, fenêtre « Parlys » présente et processus réactif. Le renderer
charge le profil habituel `%APPDATA%\parlys` et le journal confirme la reprise
du pipeline audio. Aucun échec de démarrage observé ; deux avertissements
de dépréciation subsistent (`ScriptProcessorNode` et la signature historique
de `console-message`). Journaux : `_audit/activation-stdout.log` et
`_audit/activation-stderr.log`. Aucune dictée du micro physique n'a été envoyée
dans le cadre de cette validation finale.

# Fix : micro « zombie » après veille/idle + mots hallucinés (« Merci. »)

## Symptômes rapportés (2026-07-08)
1. Parfois la parole n'est pas détectée (surtout après une longue période sans
   utilisation, ou juste après l'ouverture). Le contournement utilisateur :
   basculer compact → confortable → compact (= recréation de fenêtre = pipeline
   audio neuf).
2. Des mots jamais prononcés apparaissent (« merci », etc.), parfois sans même
   parler.

## Causes racines identifiées
- `useAudioRecorder` garde un pipeline PCM chaud en continu mais ne vérifie
  jamais que des échantillons ARRIVENT : après veille Windows / changement de
  périphérique / AudioContext suspendu, `stream.active` reste true et
  `ensureWarm()` early-return → pipeline mort en silence. `stop()` découpe
  alors ~1 s de ring buffer PÉRIMÉ (writeCount gelé) et l'expédie à Whisper →
  hallucination sur silence/vieux audio. Pire : si writeCount est gelé,
  `count === 0` → return silencieux → pilule bloquée en état « recording ».
- Aucune barrière « y a-t-il de la parole ? » avant l'appel API : un appui
  sans parole expédie le pré-roll (≥1 s de silence) → Whisper hallucine
  (« Merci. » est LE token silence français classique).
- `applySegmentFilter` (whisper.ts) est fail-open : si TOUS les segments sont
  jugés hallucinés (no_speech_prob…), il renvoie quand même le texte complet
  en comptant sur le regex scrubber — qui ne couvre pas « Merci. » nu.
- `postProcess` LLM tourne même sur texte vide (modes non-raw).

## Plan
- [x] Analyse complète du projet (pipelines, fenêtres, IPC, cleanup)
- [x] `src/shared/speech-gate.ts` (NOUVEAU) : DSP pur testable — RMS par
      trame 30 ms, plancher de bruit adaptatif (percentile), détection
      parole (durée cumulée + tenue vocale), trim tête/queue avec marges.
- [x] `useAudioRecorder.ts` : liveness (timestamp du dernier onaudioprocess),
      `ensureLive()` au start, watchdog 2 s (idle + capture + flux mort +
      saut d'horloge = veille), track.ended/mute + devicechange +
      systemResumed, gate anti-silence + trim dans stop(), onDrop (plus
      aucun retour silencieux), hooks d'audit + flag A/B.
- [x] `CompactView.tsx` / `MainView.tsx` : onDrop + stats.
- [x] `whisper.ts` : fail-closed quand tous les segments sont filtrés.
- [x] `ipc.ts` : skip postProcess sur texte vide ; stats loggées + audioMs
      réel dans l'historique.
- [x] `types.ts` + `validate.ts` : champs optionnels audioMs/speechMs.
- [x] `index.ts` (main) : powerMonitor → `parlys:systemResumed` ;
      PARLYS_USERDATA ; PARLYS_FAKE_AUDIO ; PARLYS_AUDIT / PARLYS_AUDIO_HEAL.
- [x] `preload.ts` : onSystemResumed.
- [x] Build (tsc main + typecheck renderer + vite) : 0 erreur.
- [x] Tests unitaires : 14/14 speech-gate + 11/11 filtre hallucinations
      (contre dist/ compilé).
- [x] E2E `scripts/_e2e-mic.js` : 17/17 sur le build exact.
- [x] Captures (_audit-mic/shots/) + rapport (_audit-mic/e2e-report.json).

## Review

**Causes racines confirmées et corrigées.**

1. *Zombie mic* : S0 (baseline, auto-guérison désactivée) reproduit le bug
   mécaniquement : `kill('suspend')` (équivalent post-veille) → ticks gelés,
   rien ne le détecte, l'utilisateur « enregistre » 2,5 s pendant lesquelles
   **zéro échantillon** arrive (tickCount 59 → 59), et stop() expédie quand
   même 1 s de ring PÉRIMÉ que Groq transcrit (« Ceci est un test. » — des
   mots jamais prononcés pendant cette capture). C'est exactement le duo de
   symptômes rapporté (rien détecté + mots inventés).
2. *Avec le fix* : S4a (suspend) → watchdog ranime en < 6 s (resume), S4b
   (périphérique mort) → reconstruction complète (rebuilds=1), et la dictée
   qui suit marche dans les deux cas. S1 : parole réelle transcrite mot pour
   mot. S2/S3 : silence et bruit sont bloqués LOCALEMENT (zéro appel API,
   pilule « Aucune parole détectée ») — la source n° 1 du « Merci. » fantôme
   est morte.
3. Filtre serveur fail-closed + LLM jamais appelé sur texte vide = double
   filet pour les clips limites qui passeraient la barrière client.

**Résultats** : build 0 erreur ; 25/25 unit ; 17/17 e2e ; captures écran
S1 « Injecté » (vert), S2/S3 « Aucune parole détectée » (ambre), S0/S4
états morts/ranimés. App utilisateur relancée sur le nouveau build.

**Risque résiduel accepté** : un locuteur TRÈS faible (RMS crête < ~0,01 sur
un micro déjà à 100 %) pourrait se voir répondre « Aucune parole détectée »
au lieu d'une transcription approximative ; le message explique quoi
corriger, et les seuils (plancher absolu 0,009, plafond adaptatif 0,045)
sont volontairement permissifs. Les logs `[recorder] ship/drop` donnent
toutes les stats pour re-calibrer au besoin.


# Long dictation cutoff ? 2026-11-05

- [x] Inspect actual Electron entry point, recorder, IPC limits and STT pipeline.
- [x] Remove fixed capture cutoff; retain samples through multiple ring wraps.
- [x] Bound provider uploads for long continuous speech and preserve boundary words.
- [x] Give each upload its own deadline; retain full duration and speech metadata.
- [x] Build, run regression tests and verify long synthetic French dictation.
- [x] Activate verified build and document evidence and limitations.

## Verification

- Removed the recorder auto-stop at 700 seconds; preserved archived PCM across ring wraps.
- Dictation IPC accepts larger recordings and retains hour-long durations/speech geometry.
- Groq uploads are bounded to 30 seconds, prefer quiet cuts, and reconcile shared words at forced cuts. Each upload has its own 60-second deadline.
- Full suite passed (57 Node test entries, including script suites); after final backend refinements, focused IPC/fidelity/chunk suites passed (34 entries). Recorder tests cover 901 seconds and 905-second multi-wrap PCM integrity at 22.05/44.1/48 kHz.
- Actual Electron capture test: 901604ms, 28851364 WAV bytes reached IPC/history, silence gate and microphone recovery passed.
- Runtime smoke passed on Electron43.8.3/Chromium150.0.7871.250.
- Final build compiled successfully. User confirmed recording ended and authorized restart; old app exited. Relaunched D:/voiceink/node_modules/electron/dist/electron.exe with dist/main/index.js: PID15924 responsive, renderer index-O1OobjSM.js loaded, microphone ensureLive succeeded. Logs: _audit/long-dictation-start-20261105.log and .err.log.
- Scope: standard dictation. Capture remains memory-backed; 256MiB base64 IPC bound permits about105min at16kHz. This is not unlimited recording; interpreter mode retains separate limits.
- Live Groq long fixture: 827.9475s captured /824.67s uploaded, 42 chunks, 87.795s processing despite429 backoffs; 130/130 phrase bodies in order including final phrase, 1.67% lexical error rate, two minor ASR wording variants documented. Evidence: _audit-transcription/long-dictation-beyond-old-cutoff.json; offline verifier --verify-saved passes. This verifies processing longer than the former60s total deadline.
- Final live continuous-background fixture:165.5895s captured,7 forced overlapping chunks,26/26 sentence bodies preserved in order; one minor plural variant and3.125% WER including spoken numbering differences. Evidence: _audit-transcription/long-dictation-continuous-background.json. These are synthetic speech tests, not a recording of the user.


# Actual long dictation delivery failure ? 2026-11-05 follow-up

User reported original issue still present and requested desktop version, real tests and feedback. Previous audio-only validation did not prove successful delivery.

- [x] Latest real session:69.499s audio,540chars retained in history; STT succeeds. Native Unicode typing aborts at flush because target lostfocus; injected=false.
- [x] Closed the actual running app per user request. Verified Desktop/Parlys.lnk targets D:/voiceink/node_modules/electron/dist/electron.exe with D:/voiceink/dist/main/index.js, not a different frozen installation.
- [x] Backed up actualuserprofile settings, switched onlyinjectMode fromtype to paste, verified other fields unchanged.
- [x] Exposed persisted injection mode in Workflow settings; accurate explanation for Ctrl+V vs simulatedtyping.
- [x]16injection safety regressions pass. Real Windows integration test usesactual compiled injection+Win32 into isolated external Electron textarea; clipboardformats restored afterward.
- [x] Realpaste540/1000/10000 chars exactlymatched (160/163/165ms), with accents/emoji/multiline and0Enter/submission/navigation. Type10000 only824received after14.145s (10s observationafterdispatch); noexception. This is an observed incomplete result, not proof that no furthercharacters could everarrive. Evidence:_audit/insertion-windows-20261105.json andscripts/test-windows-injection-live.cjs.
- [x] Renderer typecheck passed after serializingbuilds due Windows memory pressure.
- [x] Final renderer build succeeded:index-CBKa6xAU.js. Launched the ACTUAL Desktop/Parlys.lnk; mainPID8888 points to expected D:/voiceink executable+dist/main/index.js, responsivewindowParlys. Persisted injectMode remains paste andautoInjecttrue afterstartup. Desktop and testedinstallation areidentical.
