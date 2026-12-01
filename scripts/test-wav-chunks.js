'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { splitLongWav } = require('../dist/main/services/wav-chunks');
const { transcribeWithGroq } = require('../dist/main/engines/whisper');
function fixture(seconds = 80, pauses = true) {
  const rate = 8000;
  const audio = Buffer.alloc(44 + seconds * rate * 2);
  audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(rate, 24); audio.writeUInt32LE(rate * 2, 28); audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34);
  audio.write('data', 36); audio.writeUInt32LE(audio.length - 44, 40);
  for (let i = 0; i < seconds * rate; i++) {
    const quiet = pauses && (i / rate) % 6 > 5;
    audio.writeInt16LE(quiet ? 0 : Math.round(Math.sin(i * .2) * 5000), 44 + i * 2);
  }
  return audio;
}
const audio = fixture();
test('partition retains every PCM sample once, ordered, with valid WAV headers', () => {
  const chunks = splitLongWav(audio);
  assert.ok(chunks.length > 2);
  assert.equal(chunks[0].startMs, 0);
  assert.equal(chunks.at(-1).endMs, 80000);
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    assert.equal(chunk.audio.readUInt32LE(4), chunk.audio.length - 8);
    assert.equal(chunk.audio.readUInt32LE(40), chunk.audio.length - 44);
    if (i) {
      assert.equal(chunks[i - 1].endMs, chunk.startMs);
      // Every boundary lies inside the generated one-second quiet gap.
      assert.ok((chunk.startMs / 1000) % 6 > 5.2);
      assert.ok((chunk.startMs / 1000) % 6 < 5.8);
    }
  }
  assert.deepEqual(Buffer.concat(chunks.map((c) => c.audio.subarray(44))), audio.subarray(44));
});
test('short, malformed and unsupported WAVs stay on original path', () => {
  assert.equal(splitLongWav(fixture(20)), null);
  assert.equal(splitLongWav(Buffer.from('webm bytes')), null);
  assert.equal(splitLongWav(audio.subarray(0, audio.length - 1)), null);
  const stereo = Buffer.from(audio); stereo.writeUInt16LE(2, 22);
  assert.equal(splitLongWav(stereo), null);
});

test('continuous speech has bounded chunks and overlapping context without missing samples', () => {
  const source = fixture(180, false);
  const chunks = splitLongWav(source);
  assert.ok(chunks.length > 5);
  const payloads = [];
  for (const chunk of chunks) {
    assert.ok(chunk.endMs - chunk.startMs <= 30000);
    assert.ok(chunk.ownership);
    const start = Math.round(chunk.ownership.startMs * 8);
    const end = Math.round(chunk.ownership.endMs * 8);
    payloads.push(chunk.audio.subarray(44 + start * 2, 44 + end * 2));
  }
  assert.deepEqual(Buffer.concat(payloads), source.subarray(44));
  assert.equal(chunks[0].endMs - chunks[1].startMs, 6000);
});

test('continuous speech retains boundary words once despite clock drift and real repeated phrases', async () => {
  const source = fixture(80, false);
  const chunks = splitLongWav(source);
  // Include words straddling boundaries, apostrophes and real repetition.
  const all = Array.from({ length: 160 }, (_, i) => ({
    word: i % 3 === 0 ? "l'équipe" : i % 3 === 1 ? 'continue' : 'encore.',
    start: i * .5 - .2, end: i * .5 + .2,
  }));
  let calls = 0;
  const original = global.fetch;
  global.fetch = async () => {
    const chunk = chunks[calls++];
    const clockDrift = calls % 2 ? 0.12 : -0.08;
    const words = all.filter((word) => (word.start + word.end) * 500 >= chunk.startMs
      && (word.start + word.end) * 500 < chunk.endMs)
      .map((word) => ({ ...word, start: word.start - chunk.startMs / 1000 + clockDrift, end: word.end - chunk.startMs / 1000 + clockDrift }));
    return new Response(JSON.stringify({ text: words.map((word) => word.word).join(' '), words }));
  };
  try {
    const result = await transcribeWithGroq(source, 'audio/wav', { groqApiKey: 'offline' });
    assert.equal(result.text, all.map((word) => word.word).join(' '));
    assert.equal(calls, chunks.length);
  } finally { global.fetch = original; }
});

test('unmatchable overlap decodes every original sample exactly once during recovery', async () => {
  const source = fixture(80, false);
  const initial = splitLongWav(source).length;
  const original = global.fetch;
  let calls = 0;
  const retried = [];
  global.fetch = async (_url, options) => {
    if (calls++ < initial) return new Response(JSON.stringify({ text: 'Distinct' + calls }));
    const wav = Buffer.from(await options.body.get('file').arrayBuffer());
    assert.equal(wav.readUInt32LE(40), wav.length - 44);
    retried.push(wav.subarray(44));
    return new Response(JSON.stringify({ text: 'Passage ' + retried.length + '.' }));
  };
  try {
    const result = await transcribeWithGroq(source, 'audio/wav', { groqApiKey: 'offline' });
    assert.equal(result.text, 'Passage 1. Passage 2.');
    assert.deepEqual(Buffer.concat(retried), source.subarray(44));
  } finally { global.fetch = original; }
});

test('identical repeated text without word timing is never guessed to be redundant', async () => {
  const original = global.fetch;
  let calls = 0;
  global.fetch = async () => { calls++; return new Response(JSON.stringify({ text: 'Une vraie phrase répétée.' })); };
  try {
    const result = await transcribeWithGroq(fixture(80, false), 'audio/wav', { groqApiKey: 'offline' });
    assert.equal(result.text, 'Une vraie phrase répétée. Une vraie phrase répétée.');
    assert.equal(calls, 6);
  } finally { global.fetch = original; }
});

test('overlap in a client-confirmed long pause retains adjacent text untouched', async () => {
  const original = global.fetch;
  const source = fixture(80, false), chunks = splitLongWav(source);
  const texts = chunks.map((_, i) => 'Phrase distincte ' + i + '.');
  let calls = 0;
  global.fetch = async () => new Response(JSON.stringify({ text: texts[calls++] }));
  const speechMeta = { startMs: 1000, endMs: 79000, intervalsMs: [[1000, 10000], [30000, 35000], [54000, 59000], [78000, 79000]] };
  try {
    const result = await transcribeWithGroq(source, 'audio/wav', { groqApiKey: 'offline' }, undefined, { speechMeta });
    assert.equal(result.text, texts.join(' '));
  } finally { global.fetch = original; }
});

test('successful long dictation may exceed one clip deadline across multiple batches', async () => {
  const original = global.fetch;
  global.fetch = async (_url, options) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 80);
      options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(options.signal.reason); }, { once: true });
    });
    return new Response(JSON.stringify({ text: 'Complet.' }));
  };
  try {
    const start = Date.now();
    const result = await transcribeWithGroq(fixture(300), 'audio/wav', { groqApiKey: 'offline' }, undefined, { timeoutMs: 250 });
    assert.ok(Date.now() - start > 250);
    assert.ok(result.text.length > 50);
  } finally { global.fetch = original; }
});

test('one stalled clip times out and aborts the remaining long transcription', async () => {
  const original = global.fetch;
  let calls = 0;
  global.fetch = async (_url, options) => {
    calls++;
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  };
  try {
    await assert.rejects(transcribeWithGroq(audio, 'audio/wav', { groqApiKey: 'offline' }, undefined, { timeoutMs: 30 }), /Transcription trop lente/);
    assert.equal(calls, 2);
  } finally { global.fetch = original; }
});
test('partition accepts extra odd-sized RIFF chunks and preserves all samples', () => {
  const junk = Buffer.alloc(10); junk.write('JUNK'); junk.writeUInt32LE(1, 4); junk[8] = 1;
  const decorated = Buffer.concat([audio.subarray(0, 36), junk, audio.subarray(36)]);
  decorated.writeUInt32LE(decorated.length - 8, 4);
  const chunks = splitLongWav(decorated);
  assert.ok(chunks);
  assert.deepEqual(Buffer.concat(chunks.map((c) => c.audio.subarray(44))), audio.subarray(44));
});
test('speech timestamps are intersected and rebased for each chunk', () => {
  const meta = { startMs: 0, endMs: 79000, intervalsMs: Array.from({ length: 14 }, (_, i) => [i * 6000, Math.min(79000, i * 6000 + 5000)]) };
  const chunks = splitLongWav(audio, meta);
  for (const chunk of chunks) {
    assert.ok(chunk.speechMeta);
    for (const [start, end] of chunk.speechMeta.intervalsMs) {
      assert.ok(start >= 0);
      assert.ok(end <= chunk.endMs - chunk.startMs);
      assert.ok(end > start);
    }
    assert.ok(chunk.speechMeta.endMs <= chunk.endMs - chunk.startMs);
  }
});
test('bounded parallel uploads preserve transcription order even when responses arrive out of order', async () => {
  const original = global.fetch;
  let calls = 0, active = 0, peak = 0;
  global.fetch = async (_url, options) => {
    const index = calls++;
    active++; peak = Math.max(peak, active);
    assert.equal(options.body.get('file').type, 'audio/wav');
    await new Promise((resolve) => setTimeout(resolve, index === 0 ? 30 : 5));
    active--;
    return new Response(JSON.stringify({ text: 'Bloc ' + index + '.', language: 'french' }));
  };
  try {
    const result = await transcribeWithGroq(audio, 'audio/wav', { groqApiKey: 'offline', language: 'auto' });
    assert.equal(result.text, Array.from({ length: calls }, (_, i) => 'Bloc ' + i + '.').join(' '));
    assert.equal(result.language, 'fr');
    assert.equal(peak, 2);
    assert.equal(calls, splitLongWav(audio).length);
  } finally { global.fetch = original; }
});
test('one failed upload aborts sibling and never returns a partial transcription', async () => {
  const original = global.fetch;
  let calls = 0, aborted = 0;
  global.fetch = async (_url, options) => {
    if (calls++ === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response('', { status: 401 });
    }
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => { aborted++; reject(options.signal.reason); }, { once: true }));
  };
  try {
    await assert.rejects(transcribeWithGroq(audio, 'audio/wav', { groqApiKey: 'offline' }), /Clé API Groq/);
    assert.equal(calls, 2);
    assert.equal(aborted, 1);
  } finally { global.fetch = original; }
});
test('a dropped socket retries the same recording, including dropped response bodies', async () => {
  const original = global.fetch;
  const uploads = [];
  global.fetch = async (_url, options) => {
    uploads.push(Buffer.from(await options.body.get('file').arrayBuffer()));
    if (uploads.length === 1) throw new TypeError('fetch failed');
    if (uploads.length === 2) return new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('terminated')); },
    }));
    return new Response(JSON.stringify({ text: 'Texte intégral.' }));
  };
  try {
    const sample = fixture(5);
    const result = await transcribeWithGroq(sample, 'audio/wav', { groqApiKey: 'offline' });
    assert.equal(result.text, 'Texte intégral.');
    assert.deepEqual(uploads, [sample, sample, sample]);
  } finally { global.fetch = original; }
});
test('a successful HTTP status without any transcription never becomes an empty successful chapter', async () => {
  const original = global.fetch;
  global.fetch = async () => new Response('{}');
  try {
    await assert.rejects(transcribeWithGroq(audio, 'audio/wav', { groqApiKey: 'offline' }), /incomplète/);
  } finally { global.fetch = original; }
});
test('after a rate limit both workers share the cooldown and space their retries', async () => {
  const original = global.fetch;
  const starts = [];
  global.fetch = async () => {
    starts.push(Date.now());
    if (starts.length <= 2) return new Response('', { status: 429 });
    return new Response(JSON.stringify({ text: 'Complet.' }));
  };
  try {
    const result = await transcribeWithGroq(audio, 'audio/wav', { groqApiKey: 'offline' });
    assert.equal(starts.length, splitLongWav(audio).length + 2);
    assert.equal(result.text, Array(starts.length - 2).fill('Complet.').join(' '));
    for (let i = 2; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 320);
  } finally { global.fetch = original; }
});
test('already-cancelled dictation issues no upload', async () => {
  const original = global.fetch;
  global.fetch = async () => { assert.fail('cancelled request must not upload'); };
  try {
    await assert.rejects(transcribeWithGroq(audio, 'audio/wav', { groqApiKey: 'offline' }, AbortSignal.abort(new Error('cancelled'))), /cancelled/);
  } finally { global.fetch = original; }
});

