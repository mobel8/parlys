// Offline fidelity and provider failure regressions; run after build:main.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { DEFAULT_SETTINGS } = require('../dist/shared/types');
const { applySegmentFilter, transcribeWithGroq } = require('../dist/main/engines/whisper');
const { postProcess, translateText, streamTranslate, prewarmGroq, prewarmLlm } = require('../dist/main/engines/llm');
const { applyReplacements } = require('../dist/main/services/replacements');
const { waitForRetry, retryDelay } = require('../dist/main/services/retry');
const settings = { ...DEFAULT_SETTINGS, groqApiKey: 'test-only', llmProvider: 'groq' };
const good = (text, start, end) => ({ text, start, end, no_speech_prob: 0.01, avg_logprob: -0.1 });
const meta = { intervalsMs: [[0, 1800]], startMs: 0, endMs: 1800 };
async function mockFetch(fn, run) {
  const original = global.fetch;
  global.fetch = fn;
  try { return await run(); } finally { global.fetch = original; }
}
const json = (obj) => new Response(JSON.stringify(obj), { headers: { 'content-type': 'application/json' } });
async function collect(generator) { let result = ''; for await (const delta of generator) result += delta; return result; }

test('literal replacement preserves dollars and regex replacement tokens', () => {
  const target = "$& $' $$ $1 $100";
  assert.equal(applyReplacements('prix', [{ from: 'prix', to: target, enabled: true }]), target);
});
test('dictionary newline escapes and Unicode boundaries remain supported', () => {
  assert.equal(applyReplacements('été préété été', [{ from: 'été', to: '\\n', enabled: true, wholeWord: true }]), '\n préété \n');
});
test('Whisper response text preserves spacing and newlines when no segment is removed', () => {
  const text = 'Bonjour Paul.\n\nÀ demain !';
  assert.equal(applySegmentFilter({ text, segments: [good('Bonjour', 0, 1), good('Paul. À demain !', 1, 3)] }), text);
});
test('Whisper words split at apostrophes cannot delete adjacent real words', () => {
  const text = "Je vous confirme l'arrivée demain. Merci.";
  const words = ['Je', 'vous', 'confirme', "l'", 'arrivée', 'demain', 'Merci.'].map((word, i) => ({ word, start: i === 6 ? 2.6 : i * .25 }));
  assert.equal(applySegmentFilter({ text, segments: [good(text, 0, 3)], words }, meta), "Je vous confirme l'arrivée demain.");
});
test('tail deletion verifies lexical alignment instead of guessing token counts', () => {
  const text = 'Je confirme le montant de 500 euros.';
  const words = ['Je', 'confirme', 'le', 'montant', 'de', 'Merci'].map((word, i) => ({ word, start: i === 5 ? 2.6 : i * .25 }));
  assert.equal(applySegmentFilter({ text, segments: [good(text, 0, 3)], words }, meta), text);
});
test('tail deletion supports Chinese without whitespace', () => {
  const text = '请明天发送报告。谢谢。';
  const words = ['请', '明天', '发送', '报告', '谢谢'].map((word, i) => ({ word, start: i === 4 ? 2.6 : i * .3 }));
  assert.equal(applySegmentFilter({ text, segments: [good(text, 0, 3)], words }, meta), '请明天发送报告。');
});
test('network retry removes abort listeners after successful wait', async () => {
  const controller = new AbortController();
  await waitForRetry(1, controller.signal);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  controller.abort(new Error('cancelled'));
  await assert.rejects(waitForRetry(1, controller.signal), /cancelled/);
});
test('Retry-After seconds and dates are honoured with Groq hints', () => {
  assert.equal(retryDelay(350, new Response('', { headers: { 'retry-after': '2' } }), ''), 2000);
  assert.equal(retryDelay(350, new Response(''), 'try again in 3.5s'), 3500);
  const date = new Date(Date.now() + 5000).toUTCString();
  assert.ok(retryDelay(350, new Response('', { headers: { 'retry-after': date } }), '') > 3500);
});
test('postprocessing cancels a 30-second backoff promptly', async () => {
  const controller = new AbortController();
  let calls = 0, failures = 0;
  await mockFetch(async () => { calls++; setTimeout(() => controller.abort(), 10); return new Response('try again in 30s', { status: 429 }); }, async () => {
    const start = Date.now();
    assert.equal(await postProcess('Texte intact.', 'natural', settings, 'fr', () => failures++, controller.signal), 'Texte intact.');
    assert.ok(Date.now() - start < 1000);
  });
  assert.equal(calls, 1); assert.equal(failures, 1);
});
test('Whisper cancels Retry-After without issuing another upload', async () => {
  const controller = new AbortController();
  let calls = 0;
  await mockFetch(async () => { calls++; setTimeout(() => controller.abort(), 10); return new Response('', { status: 429, headers: { 'retry-after': '30' } }); }, async () => {
    const start = Date.now();
    await assert.rejects(transcribeWithGroq(Buffer.from('synthetic'), 'audio/wav', settings, controller.signal), { name: 'AbortError' });
    assert.ok(Date.now() - start < 1000);
  });
  assert.equal(calls, 1);
});
test('truncated postprocessing preserves source and signals failure for each backend', async () => {
  for (const provider of ['groq', 'anthropic', 'ollama']) {
    let failures = 0;
    const data = provider === 'anthropic' ? { content: [{ type: 'text', text: 'Partiel' }], stop_reason: 'max_tokens' }
      : provider === 'ollama' ? { message: { content: 'Partiel' }, done_reason: 'length' }
      : { choices: [{ message: { content: 'Partiel' }, finish_reason: 'length' }] };
    await mockFetch(async () => json(data), async () => {
      assert.equal(await postProcess('Texte intégral.', 'natural', { ...settings, llmProvider: provider, llmApiKey: 'test-only' }, 'fr', () => failures++), 'Texte intégral.');
    });
    assert.equal(failures, 1, provider);
  }
});
test('Ollama and Anthropic HTTP and empty-response failures are visible', async () => {
  for (const provider of ['ollama', 'anthropic']) {
    for (const response of [() => new Response('', { status: 500 }), () => json({})]) {
      let failures = 0;
      await mockFetch(async () => response(), async () => {
        assert.equal(await postProcess('Source', 'natural', { ...settings, llmProvider: provider, llmApiKey: 'test-only' }, 'fr', () => failures++), 'Source');
      });
      assert.equal(failures, 1, provider);
    }
  }
});
test('translation rejects partial output and increases budget for long dictations', async () => {
  const source = 'Texte long. '.repeat(300);
  let failures = 0;
  await mockFetch(async (_url, options) => {
    assert.ok(JSON.parse(options.body).max_tokens > 512);
    return json({ choices: [{ message: { content: 'Partial' }, finish_reason: 'length' }] });
  }, async () => assert.equal(await translateText(source, 'en', settings, 'fr', () => failures++), source));
  assert.equal(failures, 1);
});
test('translation never sends another providers credential to Groq', async () => {
  let failures = 0;
  await mockFetch(async () => { throw new Error('must not send a request'); }, async () => {
    assert.equal(await translateText('Source', 'en', { ...settings, groqApiKey: '', llmProvider: 'anthropic', llmApiKey: 'other-provider-secret' }, 'fr', () => failures++), 'Source');
  });
  assert.equal(failures, 1);
});
function streamResponse(events, size = 1) {
  const bytes = new TextEncoder().encode(events);
  let offset = 0;
  return new Response(new ReadableStream({ pull(controller) {
    if (offset >= bytes.length) { controller.close(); return; }
    controller.enqueue(bytes.slice(offset, offset + size)); offset += size;
  } }));
}
const event = (content, reason = null) => JSON.stringify({ choices: [{ delta: { content }, finish_reason: reason }] });
test('SSE accepts CRLF and UTF-8 characters split across single-byte chunks', async () => {
  const events = 'data: ' + event('Été ') + '\r\n\r\ndata: ' + event('中文.', 'stop') + '\r\n\r\ndata: [DONE]\r\n\r\n';
  await mockFetch(async () => streamResponse(events), async () => assert.equal(await collect(streamTranslate('source', 'fr', settings, 'en')), 'Été 中文.'));
});
test('SSE retains a final event without a blank line', async () => {
  await mockFetch(async () => streamResponse('data: ' + event('Complet.', 'stop')), async () => assert.equal(await collect(streamTranslate('source', 'fr', settings, 'en')), 'Complet.'));
});
test('SSE truncated and malformed responses fail instead of silently succeeding', async () => {
  for (const events of ['data: ' + event('Partial') + '\n\n', 'data: ' + event('Partial', 'length') + '\n\n', 'data: {invalid}\n\n']) {
    await mockFetch(async () => streamResponse(events), async () => assert.rejects(collect(streamTranslate('source', 'fr', settings, 'en'))));
  }
});
test('leaving the translation generator cancels its HTTP stream', async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: ' + event('Premier') + '\n\n')); },
    cancel() { cancelled = true; },
  }));
  await mockFetch(async () => response, async () => {
    const generator = streamTranslate('source', 'fr', settings, 'en');
    assert.equal((await generator.next()).value, 'Premier');
    await generator.return();
  });
  assert.equal(cancelled, true);
});
test('warm-up requests share an origin window and carry a cancellation deadline', async () => {
  let calls = 0;
  await mockFetch(async (_url, options) => {
    calls++;
    assert.ok(options.signal instanceof AbortSignal);
    return new Response('');
  }, async () => {
    prewarmGroq('offline-warm-key');
    prewarmLlm({ ...settings, groqApiKey: 'offline-warm-key' });
    prewarmGroq('offline-warm-key');
    await new Promise((resolve) => setImmediate(resolve));
  });
  assert.equal(calls, 1);
});

