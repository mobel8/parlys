'use strict';
// Offline regressions against the actual TypeScript handlers; no microphone,
// provider requests, clipboard writes or user profile access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
function loader(stubs = {}) {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const localRequire = (id) => {
      if (Object.hasOwn(stubs, id)) return stubs[id];
      if (id.startsWith('.')) return load(path.resolve(path.dirname(file), id) + '.ts');
      return require(id);
    };
    vm.runInNewContext(code, {
      module: mod, exports: mod.exports, require: localRequire, Buffer,
      console: { log() {}, warn() {}, error() {} }, process,
      AbortController, DOMException, setTimeout, clearTimeout, setImmediate,
    }, { filename: file });
    return mod.exports;
  }
  return (relative) => load(path.join(root, relative));
}
const { DEFAULT_SETTINGS, IPC } = loader()('src/shared/types.ts');
function pipeline() {
  const handlers = new Map();
  const calls = { stt: [], copies: [], history: [], injected: [], pp: [] };
  const state = {
    settings: { ...DEFAULT_SETTINGS, autoCopy: true, autoInject: false },
    stt: async () => ({ text: 'Bonjour à bientôt !', language: 'fr' }),
    translate: async (text, _target, _settings, _lang, fail) => { fail(); return text; },
    inject: async (text) => calls.injected.push(text),
  };
  const noop = () => {};
  const load = loader({
    electron: {
      ipcMain: { handle: (id, fn) => handlers.set(id, fn), on: noop },
      clipboard: { writeText: (text) => calls.copies.push(text) },
      app: {}, dialog: {}, BrowserWindow: { getAllWindows: () => [] },
    },
    './services/config': { getSettings: () => state.settings, setSettings: (patch) => Object.assign(state.settings, patch) },
    './engines/whisper': { transcribeWithGroq: async (_buf, _mime, settings, signal) => {
      calls.stt.push(settings.language); return state.stt(signal);
    } },
    './engines/llm': {
      postProcess: async (text, _mode, _settings, lang) => { calls.pp.push(lang); return text; },
      translateText: (...args) => state.translate(...args),
      streamTranslate: async function* () {}, prewarmGroq: noop, prewarmLlm: noop,
    },
    './engines/tts': { streamTTS: async function* () {} },
    './engines/tts/catalog': { listVoices: async () => [] },
    './engines/tts/cartesia': { prewarmCartesia: noop },
    './services/history': { addHistory: (entry) => calls.history.push(entry), listHistory: () => calls.history },
    './services/injection': { injectText: (text) => state.inject(text), copyToClipboard: noop },
    './shortcuts': { reRegisterShortcuts: noop }, './updater': {},
  });
  load('src/main/ipc.ts').registerIpc();
  const invoke = (id, req, ownerId = 1) => handlers.get(id)({ sender: { id: ownerId } }, req);
  return { state, calls, invoke };
}
const audio = { audioBase64: Buffer.alloc(1600).toString('base64'), mimeType: 'audio/wav', mode: 'raw' };
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('PASS', name); }
(async () => {
  await test('explicit dictation language overrides persisted language', async () => {
    const p = pipeline(); await p.invoke(IPC.TRANSCRIBE, { ...audio, language: 'en' });
    assert.deepEqual(p.calls.stt, ['en']);
  });
  await test('automatic listener language stays automatic across utterances', async () => {
    const p = pipeline();
    await p.invoke(IPC.LISTENER_TRANSCRIBE, { ...audio, sourceLang: 'auto' });
    await p.invoke(IPC.LISTENER_TRANSCRIBE, { ...audio, sourceLang: 'auto' });
    assert.deepEqual(p.calls.stt, ['auto', 'auto']);
  });
  await test('silent result preserves clipboard and history', async () => {
    const p = pipeline(); p.state.stt = async () => ({ text: '', language: 'fr' });
    const response = await p.invoke(IPC.TRANSCRIBE, audio);
    assert.equal(response.empty, true); assert.equal(p.calls.copies.length, 0);
    assert.equal(p.calls.history.length, 0);
  });
  await test('history exists when success is acknowledged', async () => {
    const p = pipeline(); const response = await p.invoke(IPC.TRANSCRIBE, audio);
    assert.equal(response.ok, true); assert.equal(p.calls.history.length, 1);
    assert.equal(p.calls.history[0].finalText, response.finalText);
  });
  await test('failed injection preserves text and prevents an automatic retry', async () => {
    const p = pipeline(); p.state.settings.autoInject = true;
    p.state.inject = async (text) => { p.calls.copies.push(text); throw new Error('partial input'); };
    const response = await p.invoke(IPC.TRANSCRIBE, audio);
    assert.equal(response.ok, true); assert.equal(response.injected, false);
    assert.equal(response.injectionFailed, true); assert.equal(p.calls.history.length, 1);
    assert.equal(p.calls.copies[0], response.finalText);
  });
  await test('long dictation speech timestamps retain their full timeline', async () => {
    const { validateTranscribeRequest } = loader()('src/main/services/validate.ts');
    const response = validateTranscribeRequest({ ...audio, audioMs: 700000,
      speech: { startMs: 100, endMs: 699900, intervalsMs: [[100, 699900]] } });
    assert.equal(response.audioMs, 700000); assert.equal(response.speech.endMs, 699900);
    assert.equal(response.speech.intervalsMs[0][1], 699900);
    const malformed = validateTranscribeRequest({ ...audio,
      speech: { startMs: -100, endMs: 3000, intervalsMs: [[-100, 3000]] } });
    assert.equal(malformed.speech, undefined);
  });
  await test('hour-long dictation retains metadata, all intervals and larger audio payload', async () => {
    const { validateTranscribeRequest, validateInterpretRequest } = loader()('src/main/services/validate.ts');
    const speech = { startMs: 100, endMs: 3599900,
      intervalsMs: Array.from({ length: 600 }, (_, i) => [100 + i * 6000, 5900 + i * 6000]) };
    // Above the previous ~24 MiB decoded-audio ceiling.
    const request = { ...audio, audioBase64: 'A'.repeat(34 * 1024 * 1024), audioMs: 3600000, speechMs: 3480000, speech };
    const result = validateTranscribeRequest(request);
    assert.ok(result); assert.equal(result.audioBase64.length, request.audioBase64.length);
    assert.equal(result.audioMs, 3600000); assert.equal(result.speechMs, 3480000);
    assert.deepEqual(JSON.parse(JSON.stringify(result.speech)), speech);
    // Short phrase interpretation keeps its separate resource bound.
    assert.equal(validateInterpretRequest(request), null);
    const p = pipeline();
    const response = await p.invoke(IPC.TRANSCRIBE, { ...audio, audioMs: 3600000, speech });
    assert.equal(response.ok, true); assert.equal(p.calls.history[0].audioMs, 3600000);
  });
  await test('failed translation preserves source-language post-processing and metadata', async () => {
    const p = pipeline();
    const response = await p.invoke(IPC.TRANSCRIBE, { ...audio, mode: 'natural', translateTo: 'en' });
    assert.equal(response.translateFailed, true); assert.equal(response.translatedTo, undefined);
    assert.equal(p.calls.history[0].translatedTo, undefined); assert.deepEqual(p.calls.pp, ['fr']);
  });
  await test('real speech-gate geometry survives validation at capture sample rates', async () => {
    const load = loader();
    const { analyzeSpeech, speechMetaFor } = load('src/shared/speech-gate.ts');
    const { validateTranscribeRequest } = load('src/main/services/validate.ts');
    for (const rate of [16000, 44100, 48000]) {
      const pcm = new Int16Array(rate * 8);
      for (let i = 0; i < pcm.length; i++) {
        const seconds = i / rate;
        if ((seconds > 0.417 && seconds < 2.613) || (seconds > 3.523 && seconds < 7.247)) {
          pcm[i] = Math.round(Math.sin(i * 0.17) * 5000);
        }
      }
      const analysis = analyzeSpeech(pcm, rate);
      assert.equal(analysis.hasSpeech, true, String(rate));
      const speech = speechMetaFor(analysis, rate);
      const validated = validateTranscribeRequest({ ...audio, speech });
      assert.equal(JSON.stringify(validated.speech), JSON.stringify(speech), String(rate));
    }
  });
  await test('clipboard-only output sanitizes invisible controls', async () => {
    const p = pipeline(); p.state.stt = async () => ({ text: 'Bonjour\x1b[31m', language: 'fr' });
    await p.invoke(IPC.TRANSCRIBE, audio); assert.ok(!p.calls.copies[0].includes('\x1b'));
  });
  await test('speculation has no side effects and commits once for its owner', async () => {
    const p = pipeline();
    await p.invoke(IPC.TRANSCRIBE, { ...audio, speculative: true, specId: 's1' });
    assert.equal(p.calls.history.length, 0);
    assert.equal((await p.invoke(IPC.TRANSCRIBE_COMMIT, { specId: 's1' }, 2)).specMiss, true);
    assert.equal((await p.invoke(IPC.TRANSCRIBE_COMMIT, { specId: 's1' })).ok, true);
    assert.equal((await p.invoke(IPC.TRANSCRIBE_COMMIT, { specId: 's1' })).specMiss, true);
    assert.equal(p.calls.history.length, 1);
  });
  await test('changed transcription settings invalidate speculative output', async () => {
    const p = pipeline(); await p.invoke(IPC.TRANSCRIBE, { ...audio, speculative: true, specId: 's1' });
    p.state.settings.language = 'en';
    assert.equal((await p.invoke(IPC.TRANSCRIBE_COMMIT, { specId: 's1' })).specMiss, true);
    assert.equal(p.calls.history.length, 0);
  });
  await test('two concurrent speculative commits perform side effects only once', async () => {
    const p = pipeline(); let resolve;
    p.state.stt = () => new Promise((r) => { resolve = r; });
    const speculative = p.invoke(IPC.TRANSCRIBE, { ...audio, speculative: true, specId: 'same' });
    const first = p.invoke(IPC.TRANSCRIBE_COMMIT, { specId: 'same' });
    const second = await p.invoke(IPC.TRANSCRIBE_COMMIT, { specId: 'same' });
    assert.equal(second.specMiss, true);
    assert.equal(p.calls.copies.length, 0);
    resolve({ text: 'Une seule copie.', language: 'fr' });
    assert.equal((await first).ok, true);
    await speculative;
    assert.equal(p.calls.copies.length, 1);
    assert.equal(p.calls.history.length, 1);
  });
  await test('superseded in-flight commit cannot paste obsolete output', async () => {
    const p = pipeline(); let resolve;
    p.state.stt = () => new Promise((r) => { resolve = r; });
    const old = p.invoke(IPC.TRANSCRIBE, { ...audio, speculative: true, specId: 'old' });
    const commit = p.invoke(IPC.TRANSCRIBE_COMMIT, { specId: 'old' });
    p.state.stt = async () => ({ text: 'Nouveau', language: 'fr' });
    await p.invoke(IPC.TRANSCRIBE, { ...audio, speculative: true, specId: 'new' });
    resolve({ text: 'Obsolete', language: 'fr' }); await old;
    assert.equal((await commit).specMiss, true); assert.equal(p.calls.copies.length, 0);
  });
  await test('partial nested preferences retain sibling values', async () => {
    const saved = { settings: { ...DEFAULT_SETTINGS,
      ttsApiKey: { cartesia: 'test-c', openai: 'test-o' },
      themeEffects: { ...DEFAULT_SETTINGS.themeEffects, glowIntensity: 37 } },
      appliedMigrations: ['2026-07-19-fr-baseline'] };
    class Store { get(k, fallback) { return saved[k] ?? fallback; } set(k, v) { saved[k] = v; } }
    const config = loader({ 'electron-store': Store })('src/main/services/config.ts');
    const updated = config.setSettings({ ttsApiKey: { cartesia: 'changed' }, themeEffects: { blurStrength: 4 } });
    assert.equal(updated.ttsApiKey.openai, 'test-o'); assert.equal(updated.themeEffects.glowIntensity, 37);
    assert.equal(updated.themeEffects.blurStrength, 4);
  });
  for (const brokenRead of ['permission', 'invalid-json', 'invalid-shape']) {
    await test(`history ${brokenRead} cannot overwrite unpreserved data`, async () => {
      let writes = 0;
      const history = loader({ electron: { app: { getPath: () => '/test-only' } }, fs: {
        existsSync: () => true, readFileSync: () => {
          if (brokenRead === 'permission') throw new Error('EACCES');
          return brokenRead === 'invalid-json' ? '{' : '{}';
        }, renameSync: () => { throw new Error('EACCES'); },
        mkdirSync() {}, writeFileSync() { writes++; }, unlinkSync() {},
      } })('src/main/services/history.ts');
      assert.throws(() => history.addHistory({ id: 'new', createdAt: Date.now(), finalText: 'Texte' }));
      assert.equal(writes, 0);
    });
  }
  console.log(`${passed} reliability regressions passed`);
})().catch((error) => { console.error(error); process.exitCode = 1; });
