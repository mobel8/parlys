'use strict';
// Deterministic renderer tests: no microphone, Electron, network, or API key.
// Transpile the actual TypeScript modules, then drive browser event ordering.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const tests = [];
const test = (name, run) => tests.push({ name, run });
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

function harness({ sampleRate = 1000, mediaSource = false, getUserMedia, heal = false, interpret, blobToBase64, measurePcm = false } = {}) {
  let now = 100000;
  let nextId = 1;
  const effects = [], cleanups = [], raf = new Map(), timers = new Map();
  const processors = [], contexts = [], streams = [], recorders = [], audio = [], sources = [], calls = [], revoked = [];
  function makeStream() {
    const track = { stopped: false, stop() { this.stopped = true; } };
    const stream = { get active() { return !track.stopped; }, getTracks: () => [track] };
    streams.push(stream);
    return stream;
  }
  class Context {
    constructor() { this.sampleRate = sampleRate; this.state = 'running'; this.destination = {}; this.rms = 0; contexts.push(this); }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createScriptProcessor() {
      const proc = { connect() {}, disconnect() {}, onaudioprocess: null };
      processors.push(proc); return proc;
    }
    createAnalyser() { return {
      fftSize: 1024,
      getFloatTimeDomainData: buf => buf.fill(this.rms),
      getByteTimeDomainData: buf => buf.fill(Math.round(128 + this.rms * 128)),
    }; }
    async close() { this.state = 'closed'; }
    async resume() { this.state = 'running'; }
    async suspend() { this.state = 'suspended'; }
  }
  class Recorder {
    static isTypeSupported() { return true; }
    constructor() { this.id = recorders.length; this.state = 'inactive'; this.mimeType = 'audio/webm'; recorders.push(this); }
    start() { assert.equal(this.state, 'inactive'); this.state = 'recording'; }
    requestData() {}
    stop() { assert.equal(this.state, 'recording'); this.state = 'inactive'; this.pendingStop = true; }
    flush() {
      assert.ok(this.pendingStop); this.pendingStop = false;
      this.ondataavailable?.({ data: new Blob([`phrase-${this.id}`]) });
      this.onstop?.();
    }
  }
  class Audio {
    constructor() { this.plays = 0; this.pauses = 0; this.src = ''; audio.push(this); }
    async play() { this.plays++; }
    pause() { this.pauses++; }
    removeAttribute() { this.src = ''; }
    load() {}
  }
  class Source {
    static isTypeSupported() { return true; }
    constructor() { this.readyState = 'closed'; this.listeners = {}; this.ends = 0; sources.push(this); }
    addEventListener(name, cb) { (this.listeners[name] ??= []).push(cb); }
    addSourceBuffer() {
      const listeners = [];
      return this.sb = {
        updating: false, appended: [],
        addEventListener: (name, cb) => { if (name === 'updateend') listeners.push(cb); },
        appendBuffer(bytes) { assert.equal(this.updating, false); this.updating = true; this.appended.push(Buffer.from(bytes)); },
        complete() { this.updating = false; for (const cb of [...listeners]) cb(); },
      };
    }
    open() { this.readyState = 'open'; for (const cb of this.listeners.sourceopen ?? []) cb(); }
    endOfStream() { assert.equal(this.sb?.updating, false); this.ends++; this.readyState = 'ended'; }
  }
  const api = {
    async listenerTranscribe(payload) { calls.push({ kind: 'listener', payload }); return { ok: true, text: 'texte' }; },
    async interpret(payload) { calls.push({ kind: 'interpret', payload }); return interpret ? interpret(payload) : { ok: true, rawText: 'texte', translatedText: 'text' }; },
    onInterpretChunk() { return () => {}; },
  };
  const window = { parlys: api, addEventListener() {}, removeEventListener() {}, ...(mediaSource ? { MediaSource: Source } : {}) };
  let largestPcm = 0;
  class MeasuredPcm extends Int16Array {
    constructor(...args) {
      super(...args);
      if (typeof args[0] === 'number') largestPcm = Math.max(largestPcm, this.length);
    }
  }
  const context = vm.createContext({
    console: { log() {}, warn() {} }, Blob, ArrayBuffer, DataView, Float32Array, Float64Array,
    Int16Array: measurePcm ? MeasuredPcm : Int16Array, Uint8Array,
    Date: class extends Date { static now() { return now; } },
    Math, Promise, Error, window, location: { hash: heal ? '' : ';audioheal=0' },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    navigator: { mediaDevices: { getUserMedia: getUserMedia || (async () => makeStream()), addEventListener() {}, removeEventListener() {} } },
    AudioContext: Context, MediaRecorder: Recorder, Audio, MediaSource: Source,
    URL: { createObjectURL: () => `blob:${nextId++}`, revokeObjectURL: url => revoked.push(url) },
    atob: str => Buffer.from(str, 'base64').toString('binary'),
    requestAnimationFrame: cb => { const id = nextId++; raf.set(id, cb); return id; },
    cancelAnimationFrame: id => raf.delete(id),
    setInterval: (cb, ms) => { const id = nextId++; timers.set(id, { cb, ms }); return id; },
    clearInterval: id => timers.delete(id),
    setTimeout: (cb, ms) => { const id = nextId++; timers.set(id, { cb, ms }); return id; },
    clearTimeout: id => timers.delete(id),
  });
  const cache = new Map();
  const react = {
    useRef: current => ({ current }), useCallback: fn => fn,
    useEffect: fn => effects.push(fn),
    useState: initial => { let value = initial; return [value, next => { value = typeof next === 'function' ? next(value) : next; }]; },
  };
  function load(relative) {
    const filename = path.resolve(root, relative);
    if (cache.has(filename)) return cache.get(filename).exports;
    const module = { exports: {} }; cache.set(filename, module);
    const sourceText = process.env.AUDIO_TEST_BASELINE
      ? execFileSync('git', ['show', `${process.env.AUDIO_TEST_BASELINE}:${path.relative(root, filename).replaceAll('\\', '/')}`], { cwd: root, encoding: 'utf8' })
      : fs.readFileSync(filename, 'utf8');
    const source = ts.transpileModule(sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const requireMock = name => {
      if (name === 'react') return react;
      if (name.endsWith('/lib/blob')) return { blobToBase64: blobToBase64 || (async blob => Buffer.from(await blob.arrayBuffer()).toString('base64')) };
      return load(path.resolve(path.dirname(filename), name + '.ts'));
    };
    vm.runInContext(`(function(require,module,exports){${source}\n})`, context, { filename })(requireMock, module, module.exports);
    return module.exports;
  }
  return {
    load, calls, streams, contexts, processors, recorders, audio, sources, revoked, timers, makeStream,
    largestPcm: () => largestPcm,
    mount() { for (const effect of effects) { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); } },
    unmount() { for (const cleanup of cleanups) cleanup(); },
    tick(rms, advanceMs = 30) {
      now += advanceMs; for (const ctx of contexts) ctx.rms = rms;
      const callbacks = [...raf.values()]; raf.clear(); for (const cb of callbacks) cb(now);
    },
    feed(seconds, amplitude = 0.2) {
      const values = new Float32Array(Math.round(seconds * sampleRate));
      for (let i = 0; i < values.length; i++) values[i] = amplitude * Math.sin(i * 2 * Math.PI / 20);
      now += seconds * 1000;
      processors.at(-1).onaudioprocess?.({ inputBuffer: { getChannelData: () => values } });
    },
  };
}

for (const [name, file, exported, opts] of [
  ['listener', 'useListener', 'useListener', { targetLang: () => 'fr', inputDeviceId: () => undefined }],
  ['interpreter', 'useContinuousInterpreter', 'useContinuousInterpreter', { targetLang: () => 'fr', sourceLang: () => undefined, speakEnabled: () => false }],
]) {
  test(`${name}: stop during getUserMedia releases the late stream`, async () => {
    const pending = deferred();
    const h = harness({ getUserMedia: () => pending.promise });
    const handle = h.load(`src/renderer/hooks/${file}.ts`)[exported](opts);
    const starting = handle.start(); handle.stop();
    const stream = h.makeStream(); pending.resolve(stream); await starting;
    assert.equal(stream.active, false); assert.equal(h.contexts.length, 0);
  });
  test(`${name}: unmount during getUserMedia cannot reopen the microphone`, async () => {
    const pending = deferred(); const h = harness({ getUserMedia: () => pending.promise });
    const handle = h.load(`src/renderer/hooks/${file}.ts`)[exported](opts);
    h.mount(); const starting = handle.start(); h.unmount();
    const stream = h.makeStream(); pending.resolve(stream); await starting;
    assert.equal(stream.active, false); assert.equal(h.contexts.length, 0);
  });
  test(`${name}: late recorder events cannot corrupt the next phrase`, async () => {
    const h = harness(); const handle = h.load(`src/renderer/hooks/${file}.ts`)[exported](opts);
    await handle.start(); h.tick(0.1); const first = h.recorders.at(-1);
    h.tick(0, 300); h.tick(0, 1000); assert.equal(first.state, 'inactive');
    h.tick(0.1); const second = h.recorders.at(-1);
    assert.notEqual(second, first); assert.equal(second.state, 'recording');
    first.flush(); await settle(); assert.equal(second.state, 'recording');
    h.tick(0, 300); h.tick(0, 1000); second.flush(); await settle();
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.calls.map(c => Buffer.from(c.payload.audioBase64, 'base64').toString()), [`phrase-${first.id}`, `phrase-${second.id}`]);
    handle.stop();
  });
  test(`${name}: stop preserves a confirmed final phrase exactly once`, async () => {
    const h = harness(); const handle = h.load(`src/renderer/hooks/${file}.ts`)[exported](opts);
    await handle.start(); h.tick(0.1); h.tick(0.1, 500);
    const rec = h.recorders.at(-1); handle.stop(); rec.flush(); await settle();
    assert.equal(h.calls.length, 1); assert.equal(h.audio.length, 0);
  });
}

test('dictation: stop cancels an asynchronous start', async () => {
  const pending = deferred(); const h = harness({ getUserMedia: () => pending.promise });
  const drops = []; const handle = h.load('src/renderer/hooks/useAudioRecorder.ts').useAudioRecorder({ onDrop: reason => drops.push(reason) });
  const starting = handle.start(); handle.stop(); pending.resolve(h.makeStream()); await starting;
  assert.equal(handle.isRecording(), false); assert.equal(drops.length, 1);
});

test('interpreter: conversion preserves FIFO while network responses remain in flight', async () => {
  const encoding = deferred(), response = deferred(); let conversions = 0;
  const h = harness({
    blobToBase64: async blob => { if (++conversions === 1) await encoding.promise; return Buffer.from(await blob.arrayBuffer()).toString('base64'); },
    interpret: () => response.promise,
  });
  const handle = h.load('src/renderer/hooks/useContinuousInterpreter.ts').useContinuousInterpreter({ targetLang: () => 'fr', sourceLang: () => undefined, speakEnabled: () => false });
  await handle.start();
  for (let phrase = 0; phrase < 2; phrase++) {
    h.tick(0.1); h.tick(0.1, 200); h.tick(0, 300); h.tick(0, 1000);
    h.recorders.at(-1).flush(); await settle();
  }
  assert.equal(h.calls.length, 0); encoding.resolve(); await settle();
  assert.equal(h.calls.length, 2, 'second dispatch must not await the first network response');
  assert.deepEqual(h.calls.map(call => Buffer.from(call.payload.audioBase64, 'base64').toString()), ['phrase-0', 'phrase-1']);
  assert.ok(h.calls.every(call => call.payload.continuous === true));
  response.resolve({ ok: true }); await settle(); handle.stop();
});

test('dictation: >300 seconds preserves the beginning and complete duration', async () => {
  const h = harness(); const results = [];
  const handle = h.load('src/renderer/hooks/useAudioRecorder.ts').useAudioRecorder({ onStop: (...args) => results.push(args) });
  await handle.start(); h.feed(2, 0.15); for (let i = 0; i < 309; i++) h.feed(1, 0.3); handle.stop();
  assert.equal(results.length, 1); const [blob, , ms, stats] = results[0];
  assert.equal(ms, 311000); assert.equal(stats.truncatedMs, 0);
  const wav = new DataView(await blob.arrayBuffer());
  assert.equal(wav.getUint32(40, true), 311000 * 2);
  assert.ok(Math.abs(wav.getInt16(44 + 10, true)) < 6000, 'original quiet beginning preserved');
  assert.ok(Math.abs(wav.getInt16(44 + 4010, true)) > 9000, 'later loud samples preserved');
});

test('dictation: speaking past 700 seconds keeps recording until explicit stop', async () => {
  const h = harness(); const results = [];
  const handle = h.load('src/renderer/hooks/useAudioRecorder.ts').useAudioRecorder({ onStop: (...args) => results.push(args) });
  await handle.start(); for (let i = 0; i < 701; i++) h.feed(1);
  assert.equal(handle.isRecording(), true); assert.equal(results.length, 0);
  h.feed(200); handle.stop();
  assert.equal(results.length, 1); assert.equal(results[0][2], 901000);
  assert.equal(results[0][3].truncatedMs, 0); assert.equal(results[0][3].warning, undefined);
  handle.stop(); assert.equal(results.length, 1);
});

test('dictation: multiple wraps preserve ordered PCM at real device sample rates', async () => {
  for (const sampleRate of [22050, 44100, 48000]) {
    const h = harness({ sampleRate, measurePcm: true }); const results = [];
    const handle = h.load('src/renderer/hooks/useAudioRecorder.ts').useAudioRecorder({ onStop: (...args) => results.push(args) });
    // Start away from ring index zero, including a quiet one-second pre-roll.
    h.mount(); await settle(); h.feed(2, 0);
    await handle.start();
    for (let second = 0; second < 905; second++) h.feed(1, second < 301 ? 0.1 : second < 602 ? 0.2 : 0.3);
    assert.equal(handle.isRecording(), true); handle.stop();
    const [blob, , ms, stats] = results[0];
    assert.equal(ms, 906000); assert.equal(stats.truncatedMs, 0);
    assert.ok(h.largestPcm() <= 60 * sampleRate, 'no recorder PCM allocation should grow beyond one minute');
    const wav = new DataView(await blob.arrayBuffer());
    assert.equal(wav.getUint32(24, true), 16000);
    const count = wav.getUint32(40, true) / 2;
    assert.ok(count >= 905 * 16000, 'every spoken second must survive trimming');
    // RMS is insensitive to fractional resampling phase; verify all three
    // original amplitude bands are present in their original order.
    const rmsAt = seconds => {
      let sum = 0; const start = Math.floor(seconds * 16000);
      for (let i = start; i < start + 16000; i++) sum += wav.getInt16(44 + i * 2, true) ** 2;
      return Math.sqrt(sum / 16000);
    };
    const first = rmsAt(2), middle = rmsAt(400), last = rmsAt(903);
    assert.ok(first > 1000); assert.ok(Math.abs(middle / first - 2) < 0.01);
    assert.ok(Math.abs(last / first - 3) < 0.01);
    assert.equal(stats.warning, undefined); h.unmount();
  }
});

test('dictation: the next capture never reuses words from the previous one', async () => {
  const h = harness(); const results = [];
  const handle = h.load('src/renderer/hooks/useAudioRecorder.ts').useAudioRecorder({ onStop: (...args) => results.push(args) });
  await handle.start(); h.feed(1); handle.stop();
  await handle.start(); h.feed(0.5); handle.stop();
  assert.equal(results.length, 2); assert.equal(results[1][2], 500);
});

test('dictation: device failure preserves received words and finalizes before rebuilding', async () => {
  const h = harness({ heal: true }); const results = [];
  const handle = h.load('src/renderer/hooks/useAudioRecorder.ts').useAudioRecorder({ onStop: (...args) => results.push(args) });
  const started = handle.start(); await settle(); h.feed(0.1);
  for (const timer of [...h.timers.values()]) if (timer.ms === 40) timer.cb();
  await started; h.feed(1);
  h.streams[0].getTracks()[0].onended(); await settle();
  assert.equal(results.length, 1); assert.equal(results[0][2], 1100);
  assert.ok(results[0][3].warning); assert.equal(handle.isRecording(), false);
  assert.equal(h.streams.length, 2);
});

test('dictation: speculative commit requires the same complete PCM span', async () => {
  const h = harness(); const results = [], specs = [];
  const handle = h.load('src/renderer/hooks/useAudioRecorder.ts').useAudioRecorder({
    onStop: (...args) => results.push(args), onSpeculativeReady: (...args) => specs.push(args),
  });
  h.mount(); await settle(); await handle.start(); h.feed(1); h.feed(0.9, 0);
  const checker = [...h.timers.values()].find(timer => timer.ms === 180);
  checker.cb(); assert.equal(specs.length, 1);
  h.feed(0.5, 0); handle.stop();
  assert.equal(results[0][3].spec.id, specs[0][4]);
  assert.deepEqual(Buffer.from(await results[0][0].arrayBuffer()), Buffer.from(await specs[0][0].arrayBuffer()));
  h.unmount();
});

test('dictation: arbitrary archive boundaries preserve frame analysis and fractional resampling phase', async () => {
  const h = harness();
  const { frameRmsOfParts } = h.load('src/shared/speech-gate.ts');
  const { encodeDictationWav } = h.load('src/renderer/lib/pcm-wav.ts');
  for (const sr of [16000, 22050, 44100, 48000]) {
    const pcm = Int16Array.from({ length: sr + 33 }, (_, i) => (i * 101) % 60001 - 30000);
    const parts = [pcm.subarray(0, 7), pcm.subarray(7, 2053), pcm.subarray(2053)];
    const frameLen = Math.round(sr * 0.03);
    const actual = frameRmsOfParts(parts, sr);
    assert.equal(actual.length, Math.floor(pcm.length / frameLen));
    for (let frame = 0; frame < actual.length; frame++) {
      const samples = pcm.subarray(frame * frameLen, (frame + 1) * frameLen);
      const expected = Math.sqrt(samples.reduce((sum, s) => sum + (s / 32768) ** 2, 0) / frameLen);
      assert.equal(actual[frame], expected);
    }
    const start = 3, end = pcm.length - 19;
    const blob = encodeDictationWav(parts, sr, start, end);
    const wav = new DataView(await blob.arrayBuffer());
    const count = Math.ceil((end - start) * 16000 / sr);
    assert.equal(wav.byteLength, 44 + count * 2);
    assert.equal(wav.getUint32(40, true), count * 2);
    // Reference one output bin at a time in absolute sample coordinates.
    for (let out = 0; out < count; out++) {
      const lo = out * sr, hi = Math.min((out + 1) * sr, (end - start) * 16000);
      let sum = 0;
      for (let i = Math.floor(lo / 16000); i < Math.ceil(hi / 16000); i++) {
        const weight = Math.min(hi, (i + 1) * 16000) - Math.max(lo, i * 16000);
        sum += weight * pcm[start + i];
      }
      assert.equal(wav.getInt16(44 + 2 * out, true), Math.round(sum / (hi - lo)));
    }
  }
});

test('dictation: exact 16 kHz output at 22.05/44.1/48 kHz retains duration', async () => {
  for (const sampleRate of [22050, 44100, 48000]) {
    const h = harness({ sampleRate }); const results = [];
    const handle = h.load('src/renderer/hooks/useAudioRecorder.ts').useAudioRecorder({ onStop: (...args) => results.push(args) });
    await handle.start(); h.feed(2); handle.stop();
    const wav = new DataView(await results[0][0].arrayBuffer());
    assert.equal(wav.getUint32(24, true), 16000); assert.equal(wav.getUint32(40, true), 64000);
  }
});

test('dictation: a quiet prefix recovered at stop invalidates a truncated speculation', async () => {
  const h = harness(); const results = [], specs = [];
  const handle = h.load('src/renderer/hooks/useAudioRecorder.ts').useAudioRecorder({
    onStop: (...args) => results.push(args), onSpeculativeReady: (...args) => specs.push(args),
  });
  h.mount(); await settle(); await handle.start();
  h.feed(0.9, 0.03); h.feed(6, 0.2); h.feed(0.9, 0);
  [...h.timers.values()].find(timer => timer.ms === 180).cb(); assert.equal(specs.length, 1);
  h.feed(3, 0); handle.stop();
  assert.ok(results[0][0].size > specs[0][0].size, 'the final clip recovered the quiet prefix');
  assert.equal(results[0][3].spec, null, 'same speech end cannot authorize losing the prefix');
  h.unmount();
});

test('player: fallback respects the FIFO hold and releases completed players/URLs', async () => {
  const h = harness(); const { InterpretPlayer, InterpretPlayerQueue } = h.load('src/renderer/lib/interpret-player.ts');
  const queue = new InterpretPlayerQueue();
  let a, b; a = new InterpretPlayer('a', { onEnd: () => queue.advance(a) }, { autoStart: false });
  b = new InterpretPlayer('b', { onEnd: () => queue.advance(b) }, { autoStart: false });
  queue.add(a); queue.add(b);
  queue.route({ requestId: 'b', chunkBase64: 'Yg==', done: true });
  assert.equal(h.audio[1].plays, 0);
  queue.route({ requestId: 'a', chunkBase64: 'YQ==', done: true });
  assert.equal(h.audio[0].plays, 1); h.audio[0].onended();
  assert.equal(h.audio[1].plays, 1); assert.equal(h.revoked.length, 1);
  queue.disposeAll(); assert.equal(h.revoked.length, 2);
});

test('player: done before sourceopen drains ALL queued MP3 chunks before ending', async () => {
  const h = harness({ mediaSource: true }); const { InterpretPlayer } = h.load('src/renderer/lib/interpret-player.ts');
  const player = new InterpretPlayer('a');
  for (const value of ['YQ==', 'Yg==', 'Yw==']) player.push({ requestId: 'a', chunkBase64: value });
  player.push({ requestId: 'a', done: true });
  const source = h.sources[0]; source.open(); assert.equal(source.ends, 0);
  source.sb.complete(); assert.equal(source.ends, 0);
  source.sb.complete(); assert.equal(source.ends, 0);
  source.sb.complete(); assert.equal(source.ends, 1);
  assert.equal(Buffer.concat(source.sb.appended).toString(), 'abc'); player.dispose();
});

test('player: late sourceopen after disposal cannot revive playback', async () => {
  const h = harness({ mediaSource: true }); const { InterpretPlayer } = h.load('src/renderer/lib/interpret-player.ts');
  const player = new InterpretPlayer('a'); player.dispose(); h.sources[0].open(); await player.start();
  assert.equal(h.sources[0].sb, undefined); assert.equal(h.audio[0].plays, 0);
});

(async () => {
  let failures = 0;
  for (const { name, run } of tests) {
    try { await run(); console.log(`PASS ${name}`); }
    catch (error) { failures++; console.error(`FAIL ${name}\n${error.stack}`); }
  }
  console.log(`${tests.length - failures}/${tests.length} audio lifecycle tests passed`);
  process.exitCode = failures ? 1 : 0;
})();
