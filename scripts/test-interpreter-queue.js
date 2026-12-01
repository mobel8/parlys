'use strict';
// Real IPC handler with deterministic provider streams, no external services.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
function loadModules(stubs) {
  const cache = new Map();
  const load = (file) => {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} }; cache.set(file, mod);
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    } }).outputText;
    vm.runInNewContext(code, {
      module: mod, exports: mod.exports, Buffer, process, AbortController, DOMException,
      setTimeout, clearTimeout, setImmediate, console: { log() {}, warn() {}, error() {} },
      require: (id) => Object.hasOwn(stubs, id) ? stubs[id]
        : id.startsWith('.') ? load(path.resolve(path.dirname(file), id) + '.ts') : require(id),
    }, { filename: file });
    return mod.exports;
  };
  return (file) => load(path.join(root, file));
}
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const tick = () => new Promise((resolve) => setImmediate(resolve));
function pipeline() {
  const handlers = new Map();
  const events = [], history = [], sttCalls = [];
  const state = {
    stt: async (id) => ({ text: 'Phrase ' + id, language: 'fr' }),
    translate: async function* (text) { yield text + '.'; },
    tts: async function* (text) { yield { chunk: Buffer.from(text), mime: 'audio/mpeg' }; },
    destroyed: false,
  };
  const noop = () => {};
  let settings;
  const load = loadModules({
    electron: { ipcMain: { handle: (id, fn) => handlers.set(id, fn), on: noop }, app: {}, dialog: {},
      clipboard: { writeText: noop }, BrowserWindow: { getAllWindows: () => [] } },
    './services/config': { getSettings: () => settings },
    './engines/whisper': { transcribeWithGroq: async (buffer, _mime, _settings, signal) => {
      const id = buffer[0]; sttCalls.push({ id, signal }); return state.stt(id, signal);
    } },
    './engines/llm': { prewarmGroq: noop, prewarmLlm: noop,
      streamTranslate: (...args) => state.translate(...args),
      translateText: async (text) => text, postProcess: async (text) => text },
    './engines/tts': { streamTTS: (_settings, text, opts) => state.tts(text, opts.signal) },
    './engines/tts/cartesia': { prewarmCartesia: noop },
    './engines/tts/catalog': { listVoices: async () => [] },
    './services/history': { addHistory: (entry) => history.push(entry) },
    './services/injection': { injectText: async () => {}, copyToClipboard: noop },
    './shortcuts': { reRegisterShortcuts: noop }, './updater': {},
  });
  const { DEFAULT_SETTINGS, IPC } = load('src/shared/types.ts');
  settings = { ...DEFAULT_SETTINGS, speakTranslations: true };
  load('src/main/ipc.ts').registerIpc();
  const request = (id, continuous = true, owner = 1) => handlers.get(IPC.INTERPRET)({
    sender: { id: owner, isDestroyed: () => state.destroyed, send: (_name, event) => events.push(event) },
  }, { requestId: 'r' + id, audioBase64: Buffer.alloc(1600, id).toString('base64'),
    mimeType: 'audio/webm', targetLang: 'en', sourceLang: 'auto', continuous });
  return { state, events, history, sttCalls, request, load };
}
test('only an explicit boolean true enables continuous queuing', () => {
  const { load } = pipeline();
  const { validateInterpretRequest } = load('src/main/services/validate.ts');
  const base = { requestId: 'test', audioBase64: 'AAAA', mimeType: 'audio/webm', targetLang: 'en' };
  assert.equal(validateInterpretRequest({ ...base, continuous: true }).continuous, true);
  for (const flag of [undefined, false, 'true', 1]) assert.equal(validateInterpretRequest({ ...base, continuous: flag }).continuous, false);
});
test('slow first phrase is preserved and subsequent continuous phrases complete FIFO', async () => {
  const p = pipeline(), gate = deferred();
  p.state.stt = async (id) => { if (id === 1) await gate.promise; return { text: 'Phrase ' + id, language: 'fr' }; };
  const first = p.request(1), second = p.request(2), third = p.request(3);
  await tick();
  assert.deepEqual(p.sttCalls.map((c) => c.id), [1]);
  assert.equal(p.sttCalls[0].signal.aborted, false);
  gate.resolve();
  const results = await Promise.all([first, second, third]);
  assert.deepEqual(results.map((r) => r.rawText), ['Phrase 1', 'Phrase 2', 'Phrase 3']);
  assert.ok(results.every((r) => r.ok));
  assert.deepEqual(p.history.map((h) => h.rawText), ['Phrase 1', 'Phrase 2', 'Phrase 3']);
  assert.deepEqual(p.events.filter((e) => e.done).map((e) => e.requestId), ['r1', 'r2', 'r3']);
});
test('next phrase waits until all TTS chunks of the first have finished', async () => {
  const p = pipeline(), gate = deferred(), started = deferred();
  let active = 0, peak = 0;
  p.state.tts = async function* (text) {
    active++; peak = Math.max(peak, active);
    try {
      yield { chunk: Buffer.from(text), mime: 'audio/mpeg' };
      if (text.includes('1')) { started.resolve(); await gate.promise; }
      yield { chunk: Buffer.from('tail'), mime: 'audio/mpeg' };
    } finally { active--; }
  };
  const first = p.request(1);
  await started.promise;
  const second = p.request(2);
  await tick();
  assert.deepEqual(p.sttCalls.map((c) => c.id), [1]);
  gate.resolve();
  const results = await Promise.all([first, second]);
  assert.ok(results.every((r) => r.ok));
  assert.equal(peak, 1);
  const doneFirst = p.events.findIndex((e) => e.requestId === 'r1' && e.done);
  assert.ok(p.events.findIndex((e) => e.requestId === 'r2') > doneFirst);
});
test('one-shot requests still supersede a previous one-shot', async () => {
  const p = pipeline();
  p.state.stt = async (id, signal) => {
    if (id === 1) await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    return { text: 'Phrase ' + id, language: 'fr' };
  };
  const first = p.request(1, false);
  await tick();
  const second = p.request(2, false);
  const results = await Promise.all([first, second]);
  assert.equal(results[0].error, 'superseded');
  assert.equal(results[1].ok, true);
  assert.deepEqual(p.history.map((h) => h.rawText), ['Phrase 2']);
  assert.equal(p.events.filter((e) => e.requestId === 'r1' && e.done).length, 1);
});
test('failed middle phrase releases the queue without dropping following phrases', async () => {
  const p = pipeline();
  p.state.stt = async (id) => { if (id === 2) throw new Error('provider failure'); return { text: 'Phrase ' + id, language: 'fr' }; };
  const results = await Promise.all([p.request(1), p.request(2), p.request(3)]);
  assert.deepEqual(results.map((r) => r.ok), [true, false, true]);
  assert.deepEqual(p.history.map((h) => h.rawText), ['Phrase 1', 'Phrase 3']);
  assert.equal(p.events.filter((e) => e.requestId === 'r2' && e.done && e.error).length, 1);
});
test('queue overload returns an explicit error without evicting accepted phrases', async () => {
  const p = pipeline(), gate = deferred();
  p.state.stt = async (id) => { if (id === 1) await gate.promise; return { text: 'Phrase ' + id, language: 'fr' }; };
  const accepted = Array.from({ length: 32 }, (_, i) => p.request(i + 1));
  const rejected = await p.request(33);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /retard/);
  assert.equal(p.events.filter((e) => e.requestId === 'r33' && e.done && e.error).length, 1);
  gate.resolve();
  const results = await Promise.all(accepted);
  assert.equal(results.length, 32);
  assert.ok(results.every((r) => r.ok));
  assert.equal(p.history.length, 32);
});
test('translation failure cancels and drains in-flight TTS before the next phrase starts', async () => {
  const p = pipeline(), ttsStarted = deferred();
  let firstTtsStopped = false;
  p.state.translate = async function* (text) {
    yield text + '.';
    if (text.includes('1')) { await ttsStarted.promise; throw new Error('translation broken'); }
  };
  p.state.tts = async function* (text, signal) {
    if (text.includes('1')) {
      ttsStarted.resolve();
      try { await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); }
      finally { firstTtsStopped = true; }
    }
    yield { chunk: Buffer.from(text), mime: 'audio/mpeg' };
  };
  p.state.stt = async (id) => {
    if (id === 2) assert.equal(firstTtsStopped, true);
    return { text: 'Phrase ' + id, language: 'fr' };
  };
  const results = await Promise.all([p.request(1), p.request(2)]);
  assert.deepEqual(results.map((r) => r.ok), [false, true]);
  const done = p.events.findIndex((e) => e.requestId === 'r1' && e.done);
  assert.ok(done >= 0);
  assert.ok(!p.events.slice(done + 1).some((e) => e.requestId === 'r1'));
});
test('destroyed renderer drains queued requests without starting more provider calls', async () => {
  const p = pipeline(), gate = deferred();
  p.state.stt = async (id) => { await gate.promise; return { text: 'Phrase ' + id, language: 'fr' }; };
  const first = p.request(1), second = p.request(2);
  await tick(); p.state.destroyed = true; gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(p.sttCalls.map((c) => c.id), [1]);
});

