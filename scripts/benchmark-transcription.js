// Opt-in live benchmark: only named System.Speech-generated fixtures are uploaded.
// Credentials are read in memory and sent only to their configured Groq endpoint.
// Does not mutate settings, history, recordings, or launch the user's application.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { transcribeWithGroq } = require('../dist/main/engines/whisper');
const { analyzeSpeech, trimToSpeech, speechMetaFor } = require('../dist/shared/speech-gate');
const root = path.join(__dirname, '..');
const fixturesSource = require('./transcription-fixtures.json');
const { numbers, clauses } = fixturesSource;
function words(text) {
  return text.toLowerCase().replace(/\b(\d+)\b/g, (_, n) => numbers[Number(n) - 1] || n)
    .replace(/œ/g, 'oe').normalize('NFD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu) || [];
}
function wer(expected, actual) {
  const a = words(expected), b = words(actual);
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + Number(a[i - 1] !== b[j - 1]));
    row = next;
  }
  return { referenceWords: a.length, wordEdits: row[b.length], wordErrorRate: row[b.length] / a.length };
}
function readWav(file) {
  const data = fs.readFileSync(file);
  let rate, channels, bits, pcm;
  if (data.toString('ascii', 0, 4) !== 'RIFF') throw new Error('Not a WAV');
  for (let i = 12; i + 8 <= data.length;) {
    const id = data.toString('ascii', i, i + 4), length = data.readUInt32LE(i + 4);
    if (id === 'fmt ') { channels = data.readUInt16LE(i + 10); rate = data.readUInt32LE(i + 12); bits = data.readUInt16LE(i + 22); }
    if (id === 'data') { pcm = new Int16Array(length / 2); for (let n = 0; n < pcm.length; n++) pcm[n] = data.readInt16LE(i + 8 + n * 2); }
    i += 8 + length + length % 2;
  }
  if (channels !== 1 || bits !== 16 || !pcm) throw new Error('Expected synthetic mono PCM16');
  return { rate, pcm };
}
function wav(pcm, rate) {
  const data = Buffer.alloc(44 + pcm.length * 2);
  data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(pcm.length * 2, 40);
  for (let i = 0; i < pcm.length; i++) data.writeInt16LE(pcm[i], 44 + i * 2);
  return data;
}
async function main() {
  if (!process.argv.includes('--live')) throw new Error('Pass --live to authorize the synthetic-fixture API benchmark');
  const settings = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA, 'parlys', 'parlys-settings.json'), 'utf8')).settings;
  if (!settings?.groqApiKey) throw new Error('No configured Groq key');
  const requested = process.argv.find((v) => v.startsWith('--model='))?.slice(8);
  const model = requested || settings.sttModel || 'whisper-large-v3-turbo';
  if (!['whisper-large-v3-turbo', 'whisper-large-v3'].includes(model)) throw new Error('Unsupported benchmark model');
  const tag = process.argv.find((v) => v.startsWith('--tag='))?.slice(6) || 'current';
  if (!/^[a-z0-9-]+$/.test(tag)) throw new Error('Invalid report tag');
  const fixtures = [['short_fr.wav', 0], ['long45.wav', 8], ['long155.wav', 26]];
  const lowGain = process.argv.includes('--low-gain');
  const results = [];
  for (const [name, count] of fixtures) {
    const { pcm, rate } = readWav(path.join(root, count ? '_audit-mic' : '_audit-transcription', name));
    // Deterministic -30.5 dB microphone gain, including the final words.
    if (lowGain) for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(pcm[i] * 0.03);
    const gate = analyzeSpeech(pcm, rate);
    if (!gate.hasSpeech) throw new Error(name + ' synthetic speech was rejected');
    const audio = wav(trimToSpeech(pcm, gate), rate);
    const expected = count ? clauses.slice(0, count).map((clause, i) => 'Phrase numéro ' + numbers[i] + ' : ' + clause + '.').join(' ')
      : fixturesSource.short;
    const providerTexts = [];
    let requestCount = 0;
    const original = global.fetch;
    global.fetch = async (...args) => {
      const index = requestCount++;
      const response = await original(...args);
      if (response.ok) providerTexts[index] = (await response.clone().json()).text || '';
      return response;
    };
    const start = Date.now();
    let result;
    try { result = await transcribeWithGroq(audio, 'audio/wav', { ...settings, sttModel: model, language: 'fr' }, AbortSignal.timeout(45000), { speechMeta: speechMetaFor(gate, rate), maxRetries: 0 }); }
    finally { global.fetch = original; }
    const durationMs = Date.now() - start;
    const record = { fixture: name, model, requestCount, audioMs: Math.round(pcm.length / rate * 1000), uploadedAudioMs: Math.round((audio.length - 44) / rate / 2 * 1000), durationMs, ...wer(expected, result.text), ...count ? { expectedPhrases: count, phraseMarkers: (result.text.match(/phrase\s+(?:num[eé]ro|num|\d)/gi) || []).length } : {}, providerTextChangedByFilter: result.text !== providerTexts.map((t) => t.trim()).join(' '), expected, transcription: result.text };
    results.push(record);
    console.log(JSON.stringify({ ...record, expected: undefined, transcription: undefined }));
  }
  const output = path.join(root, '_audit-transcription');
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, 'benchmark-' + model + '-' + tag + '.json'), JSON.stringify({ generatedAt: new Date().toISOString(), lowGain, kind: 'live Groq, synthetic System.Speech fixtures, STT + audio gate, no microphone capture', results }, null, 2));
}
main().catch((err) => { console.error(err.message); process.exitCode = 1; });

