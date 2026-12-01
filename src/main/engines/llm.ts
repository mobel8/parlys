// Optional LLM post-processing. Uses Groq chat completions by default
// (very low latency) or OpenAI / Anthropic / Ollama / Cerebras if configured.
// Cerebras (api.cerebras.ai) is OpenAI-compatible and the lowest-latency
// hosted backend; when selected it also serves translation (see translateBackend).
//
// Designed to be self-contained and *loud*: every branch logs enough
// context that the user can diagnose "why didn't my mode apply?" from
// runtime.log alone — missing API key, HTTP error, empty choice, etc.

import { Mode, MODE_PROMPTS, Settings } from '../../shared/types';
import { retryDelay, waitForRetry } from '../services/retry';

const LANGUAGE_NAMES: Record<string, string> = {
  fr: 'French', en: 'English', es: 'Spanish', de: 'German',
  it: 'Italian', pt: 'Portuguese', nl: 'Dutch', pl: 'Polish',
  ru: 'Russian', ja: 'Japanese', zh: 'Chinese', ko: 'Korean',
  ar: 'Arabic',
};

/**
 * Resolve the human-readable language name the model should respond in.
 *
 * Priority:
 *  1. Whisper's detected language (passed by the caller).
 *  2. The user's explicit language setting, if not 'auto'.
 *  3. Literal fallback "the same language as the input" — the model
 *     infers from the user message.
 */
function resolveLangName(settings: Settings, hint?: string): string {
  const code = (hint || '').toLowerCase();
  if (code && LANGUAGE_NAMES[code]) return LANGUAGE_NAMES[code];
  const pref = (settings.language || '').toLowerCase();
  if (pref && pref !== 'auto' && LANGUAGE_NAMES[pref]) return LANGUAGE_NAMES[pref];
  return 'the same language as the input';
}

/**
 * Is the LLM post-processing layer effectively reachable?
 *
 * The ONLY signal we honour is "can we actually call a provider right
 * now?" — a Groq/OpenAI/Anthropic key is present, or Ollama is assumed
 * to be running locally. We deliberately do NOT gate on the old
 * `llmEnabled` setting here: selecting a non-raw mode in the mode picker
 * IS the user's intent to polish, and that is the only place users
 * actually think about modes. The legacy "Activer LLM" toggle in
 * SettingsView used to hard-block this path, which turned every mode
 * other than 'raw' into a silent no-op for the many users who never
 * opened SettingsView. `llmEnabled` is still kept on Settings so the
 * advanced-config panel can collapse its provider UI behind it, but it
 * no longer affects behaviour.
 */
function isLlmAvailable(settings: Settings): boolean {
  const p = settings.llmProvider || 'groq';
  if (p === 'ollama') return true; // local, no key needed
  if (p === 'groq') return !!(settings.groqApiKey || settings.llmApiKey);
  return !!settings.llmApiKey;
}

export async function postProcess(
  text: string,
  mode: Mode,
  settings: Settings,
  languageHint?: string,
  onFail?: () => void,
  signal?: AbortSignal,
): Promise<string> {
  if (mode === 'raw' || !text.trim()) return text;
  if (!isLlmAvailable(settings)) {
    const provider = settings.llmProvider || 'groq';
    console.warn(`[llm] mode=${mode} requested but no key configured for provider=${provider}.` +
      ` Returning raw Whisper text. Fix: set settings.groqApiKey (Groq / default) or` +
      ` settings.llmApiKey (OpenAI / Anthropic / Cerebras), or switch provider to 'ollama' for local.`);
    onFail?.();
    return text;
  }

  const template = MODE_PROMPTS[mode];
  if (!template) {
    console.warn(`[llm] unknown mode ${mode}, returning raw text`);
    onFail?.();
    return text;
  }

  const langName = resolveLangName(settings, languageHint);
  const prompt = template.replace(/\{\{LANG\}\}/g, langName);

  const provider = settings.llmProvider || 'groq';
  console.log(`[llm] postProcess mode=${mode} provider=${provider} lang=${langName} ` +
    `input=${text.length}ch`);

  try {
    let out = text;
    if (provider === 'groq') {
      out = await callOpenAICompat(text, prompt, 'https://api.groq.com/openai/v1/chat/completions',
        settings.groqApiKey || settings.llmApiKey,
        settings.llmModel || 'llama-3.3-70b-versatile',
        'groq', signal);
    } else if (provider === 'openai') {
      out = await callOpenAICompat(text, prompt, 'https://api.openai.com/v1/chat/completions',
        settings.llmApiKey, settings.llmModel || 'gpt-4o-mini', 'openai', signal);
    } else if (provider === 'cerebras') {
      out = await callOpenAICompat(text, prompt, 'https://api.cerebras.ai/v1/chat/completions',
        settings.llmApiKey, settings.llmModel || 'gpt-oss-120b', 'cerebras', signal);
    } else if (provider === 'ollama') {
      out = await callOllama(text, prompt, settings, signal);
    } else if (provider === 'anthropic') {
      out = await callAnthropic(text, prompt, settings, signal);
    } else {
      throw new Error(`Unsupported LLM provider: ${provider}`);
    }
    console.log(`[llm] postProcess done → ${out.length}ch`);
    return out;
  } catch (err: any) {
    console.error('[llm] postProcess failed, returning raw text:', err?.message || err);
    onFail?.();
    return text;
  }
}

async function callOpenAICompat(
  text: string,
  system: string,
  url: string,
  apiKey: string,
  model: string,
  label: string,
  signal?: AbortSignal,
): Promise<string> {
  if (!apiKey) {
    console.warn(`[llm:${label}] no API key — cannot post-process`);
    return text;
  }
  const body = JSON.stringify({
    model,
    temperature: 0,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: text },
    ],
  });

  // Retry on 429 (rate limit) and 5xx with exponential backoff. When
  // Groq embeds a "try again in Xs" hint we honour it instead of our
  // own schedule — usually faster. First step is 350 ms (not 1 s) to keep
  // the interactive post-process snappy on a transient blip.
  // On terminal failure we THROW (instead of silently returning the input):
  // postProcess() catches it, falls back to raw text, AND signals onFail so
  // the UI can tell the user the chosen mode didn't apply.
  const backoff = [350, 1200, 3000];
  for (let attempt = 0; attempt <= backoff.length; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body,
      // Per-call deadline / external cancellation (undefined → unchanged).
      signal,
    });
    if (res.ok) {
      const data = (await res.json()) as any;
      assertComplete(data?.choices?.[0]?.finish_reason, label);
      const out = data?.choices?.[0]?.message?.content;
      if (typeof out !== 'string' || !out.trim()) {
        console.warn(`[llm:${label}] empty / non-string response:`, JSON.stringify(data).slice(0, 200));
        throw new Error(`${label} empty response`);
      }
      return stripCodeFences(out.trim());
    }

    const retryable = res.status === 429 || (res.status >= 500 && res.status < 600);
    const errBody = await res.text().catch(() => '');
    // Aborted (timeout fired or superseded) → stop retrying and rethrow.
    if (signal?.aborted) {
      throw (signal as any).reason ?? new Error('aborted');
    }
    if (!retryable || attempt === backoff.length) {
      console.warn(`[llm:${label}] HTTP ${res.status}: ${errBody.slice(0, 300)}`);
      throw new Error(`${label} HTTP ${res.status}`);
    }

    // Parse optional "try again in <N>s" hint.
    const wait = retryDelay(backoff[attempt], res, errBody);
    console.warn(`[llm:${label}] HTTP ${res.status} — retry ${attempt + 1}/${backoff.length} in ${wait}ms`);
    await waitForRetry(wait, signal);
  }
  throw new Error(`${label} failed after retries`);
}

async function callOllama(text: string, system: string, settings: Settings, signal?: AbortSignal): Promise<string> {
  const res = await fetch('http://localhost:11434/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: settings.llmModel || 'llama3.2',
      stream: false,
      options: { temperature: 0 },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: text },
      ],
    }),
    signal,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.warn(`[llm:ollama] HTTP ${res.status}: ${body.slice(0, 300)}`);
    throw new Error(`ollama HTTP ${res.status}`);
  }
  const data = (await res.json()) as any;
  assertComplete(data?.done_reason, 'ollama');
  const out = data?.message?.content;
  if (typeof out !== 'string' || !out.trim()) throw new Error('ollama empty response');
  return stripCodeFences(out.trim());
}

async function callAnthropic(text: string, system: string, settings: Settings, signal?: AbortSignal): Promise<string> {
  if (!settings.llmApiKey) {
    console.warn('[llm:anthropic] no API key');
    return text;
  }
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': settings.llmApiKey,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: settings.llmModel || 'claude-3-5-haiku-latest',
      max_tokens: outputTokenBudget(text),
      temperature: 0,
      system,
      messages: [{ role: 'user', content: text }],
    }),
    signal,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.warn(`[llm:anthropic] HTTP ${res.status}: ${body.slice(0, 300)}`);
    throw new Error(`anthropic HTTP ${res.status}`);
  }
  const data = (await res.json()) as any;
  assertComplete(data?.stop_reason, 'anthropic');
  const out = Array.isArray(data?.content)
    ? data.content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
      .map((part: any) => part.text).join('')
    : '';
  if (!out.trim()) throw new Error('anthropic empty response');
  return stripCodeFences(out.trim());
}

// A fixed 512-token limit silently cut long dictations and CJK translations.
// Budget for expansion, with a bound; exhaustion is an error, never success.
function outputTokenBudget(text: string): number {
  return Math.min(8192, Math.max(512, text.length * 2 + 256));
}

function assertComplete(reason: unknown, label: string): void {
  if (reason === 'length' || reason === 'max_tokens' || reason === 'content_filter') {
    throw new Error(`${label} incomplete response (${reason})`);
  }
}

/**
 * Some models wrap their output in ``` markdown fences even when told
 * not to. Strip a single outer fence if present (keeps inner fences —
 * e.g. a code snippet inside the message — intact).
 */
function stripCodeFences(s: string): string {
  const m = s.match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
  return m ? m[1].trim() : s;
}

/**
 * Model ids served by Cerebras (mirrors GET /v1/models). Used only to
 * guard the *translate* model so a stale Groq id like
 * 'llama-3.1-8b-instant' can never leak into a Cerebras request. The
 * post-processing model is whatever the user picked (settings.llmModel).
 */
const CEREBRAS_MODELS = [
  'gpt-oss-120b',
  'qwen-3-235b-a22b-instruct-2507',
  'zai-glm-4.7',
  'llama3.1-8b',
];

/**
 * Resolve which OpenAI-compatible backend handles *translation*.
 *
 * Translation has always run on Groq (the STT backbone, which is always
 * keyed). When — and only when — the user explicitly selects the Cerebras
 * post-processing provider, we route translation through Cerebras too: it
 * is even lower latency than Groq and speaks the same /chat/completions
 * dialect, SSE streaming included. Every other provider keeps the exact
 * historical Groq path, so existing installs are byte-for-byte unchanged.
 */
function translateBackend(settings: Settings): { url: string; apiKey: string; model: string } {
  if ((settings.llmProvider || 'groq') === 'cerebras' && settings.llmApiKey) {
    return {
      url: 'https://api.cerebras.ai/v1/chat/completions',
      apiKey: settings.llmApiKey,
      // Default to the fast 8B for translation latency; honour an explicit
      // Cerebras model the user may have set, but never a Groq-only id.
      model: CEREBRAS_MODELS.includes(settings.translateModel) ? settings.translateModel : 'llama3.1-8b',
    };
  }
  return {
    url: 'https://api.groq.com/openai/v1/chat/completions',
    // Never send another provider's credential to Groq.
    apiKey: settings.groqApiKey || ((settings.llmProvider || 'groq') === 'groq' ? settings.llmApiKey : ''),
    model: settings.translateModel || 'llama-3.1-8b-instant',
  };
}

/**
 * Translate text to `targetCode` (ISO 639-1). Uses Groq llama-3.1-8b-instant
 * by default for minimum latency — typically 60-150 ms end-to-end on a
 * warm socket (vs 200-450 ms for 70B). The translation quality difference
 * on short utterances (1-3 sentences) is imperceptible; 8B wins on
 * latency which is what the interpreter care about.
 *
 * The system prompt is deliberately short (~12 tokens): every extra
 * token costs ~1 ms on an 8B instant deployment because of the prefix
 * processing — we cut the old verbose prompt in half with no quality
 * regression observed on a 10-phrase FR↔EN benchmark.
 *
 * If `sourceCode` is provided AND equals target, this is a no-op.
 * Falls back to source text on any error.
 */
export async function translateText(
  text: string,
  targetCode: string,
  settings: Settings,
  sourceCode?: string,
  onFail?: () => void,
  signal?: AbortSignal,
): Promise<string> {
  if (!text.trim() || !targetCode) return text;
  if (sourceCode && sourceCode.toLowerCase() === targetCode.toLowerCase()) return text;

  const targetName = LANGUAGE_NAMES[targetCode.toLowerCase()] || targetCode;
  // Compact system prompt — tested equivalent-quality on FR↔EN↔ES↔DE.
  // Every extra token adds ~1 ms of prefix processing on llama-3.1-8b-instant.
  const system = `Translate to ${targetName}. Reply with ONLY the translation, no quotes, no notes.`;

  const { url, apiKey, model } = translateBackend(settings);
  if (!apiKey) {
    console.warn('[translate] no API key for the active provider — skipping translation');
    onFail?.();
    return text;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        // Keep the TCP socket alive so subsequent requests reuse it — cuts
        // the TCP + TLS handshake (~40-80 ms) on every call after the first.
        Connection: 'keep-alive',
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: outputTokenBudget(text),
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: text },
        ],
      }),
      // Per-call deadline / external cancellation (undefined → unchanged).
      // An aborted fetch rejects and is caught below → onFail + source text,
      // matching the existing "any error → fall back to source" contract.
      signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn(`[translate] HTTP ${res.status}: ${body.slice(0, 200)}`);
      onFail?.(); // fell back to SOURCE text → wrong language, must be surfaced
      return text;
    }
    const data = (await res.json()) as any;
    assertComplete(data?.choices?.[0]?.finish_reason, 'translate');
    const out = data?.choices?.[0]?.message?.content;
    if (typeof out === 'string' && out.trim()) return out.trim();
    onFail?.();
    return text;
  } catch (err: any) {
    console.warn('[translate] error:', err?.message || err);
    onFail?.();
    return text;
  }
}

/**
 * Streaming variant of {@link translateText}. Yields one partial string
 * chunk per server-sent event. The caller is expected to accumulate
 * chunks until a **sentence boundary** is detected, then fire the TTS
 * pipeline on that partial — this is the core trick that lets the
 * interpreter start speaking before the translator has finished.
 *
 * Two extra optimizations over the non-streaming path:
 *   - `stream_options.include_usage: false` trims a few bytes from
 *     every SSE event.
 *   - We parse SSE inline instead of pulling a dependency; the Groq
 *     server emits well-formed `data: {...}\n\n` blocks.
 *
 * HTTP failures before any output can use the one-shot fallback. Once text
 * has been emitted, interrupted/incomplete streams must surface an error:
 * replaying from the beginning could duplicate sentences already spoken.
 */
/**
 * Open a TLS session to api.groq.com in the background so the next
 * translate / Whisper request reuses a warm socket instead of paying
 * the TCP + TLS handshake (~40-100 ms on a cold connection). The
 * result is intentionally discarded — we only want Node's undici
 * global agent to keep a socket in its pool.
 */
export function prewarmGroq(apiKey: string): void {
  if (!apiKey) return;
  // GET /models is cheap (no inference), idempotent, and uses the
  // same origin as both /audio/transcriptions and /chat/completions.
  prewarm('https://api.groq.com/openai/v1/models', { Authorization: `Bearer ${apiKey}` });
}

const warmRequests = new Map<string, { credential: string; until: number }>();
function prewarm(url: string, headers: Record<string, string> = {}): void {
  const credential = headers.Authorization || headers['x-api-key'] || '';
  const previous = warmRequests.get(url);
  if (previous && previous.credential === credential && previous.until > Date.now()) return;
  // Calls from record-start and transcribe share this short window. A stuck
  // warm-up cannot accumulate sockets or survive indefinitely in background.
  warmRequests.set(url, { credential, until: Date.now() + 15_000 });
  fetch(url, {
    method: 'GET', headers: { ...headers, Connection: 'keep-alive' },
    signal: AbortSignal.timeout(5000),
  }).then((r) => r.arrayBuffer()).catch(() => { /* best-effort */ });
}

/**
 * Warm the TLS socket for the configured LLM POST-PROCESS backend. The
 * dictation post-process and translation run on whatever provider the user
 * picked — often Cerebras (a DIFFERENT origin than Groq). prewarmGroq only
 * warms api.groq.com, so without this the post-process call on the
 * transcribe→paste critical path eats a cold TCP+TLS handshake. Fire this
 * alongside prewarmGroq at record-start. Best-effort, result discarded.
 */
export function prewarmLlm(settings: Settings): void {
  const provider = settings.llmProvider || 'groq';
  if (provider === 'groq') {
    // Same origin as Whisper — prewarmGroq already covers it.
    prewarmGroq(settings.groqApiKey || settings.llmApiKey || '');
    return;
  }
  if (provider === 'ollama') {
    prewarm('http://localhost:11434/api/tags');
    return;
  }
  const key = settings.llmApiKey;
  if (!key) return;
  if (provider === 'cerebras') {
    prewarm('https://api.cerebras.ai/v1/models', { Authorization: `Bearer ${key}` });
  } else if (provider === 'openai') {
    prewarm('https://api.openai.com/v1/models', { Authorization: `Bearer ${key}` });
  } else if (provider === 'anthropic') {
    // Anthropic has no public GET; a HEAD to the messages origin still opens
    // the TLS session (401 is fine — we only want the pooled socket).
    prewarm('https://api.anthropic.com/v1/models', { 'x-api-key': key, 'anthropic-version': '2023-06-01' });
  }
}

export async function* streamTranslate(
  text: string,
  targetCode: string,
  settings: Settings,
  sourceCode?: string,
  signal?: AbortSignal,
): AsyncGenerator<string, void, void> {
  if (!text.trim() || !targetCode) { return; }
  if (sourceCode && sourceCode.toLowerCase() === targetCode.toLowerCase()) {
    yield text;
    return;
  }
  const targetName = LANGUAGE_NAMES[targetCode.toLowerCase()] || targetCode;
  const system = `Translate to ${targetName}. Reply with ONLY the translation, no quotes, no notes.`;
  const { url, apiKey, model } = translateBackend(settings);
  if (!apiKey) throw new Error('No translation API key configured');

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Connection: 'keep-alive',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: outputTokenBudget(text),
      stream: true,
      stream_options: { include_usage: false },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: text },
      ],
    }),
    signal,
  });

  if (!res.ok || !res.body) {
    const body = res.ok ? '(no body)' : await res.text().catch(() => '');
    console.warn(`[translate:stream] ${res.status}: ${body.slice(0, 200)} — falling back to full translate`);
    let failed = false;
    const out = await translateText(text, targetCode, settings, sourceCode, () => { failed = true; }, signal);
    if (failed) throw new Error('Translation failed');
    yield out;
    return;
  }

  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let completed = false;
  let doneMarker = false;
  function* parseEvent(raw: string): Generator<string> {
    const payload = raw.split(/\r\n|\n|\r/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart()).join('\n').trim();
    if (!payload) return;
    if (payload === '[DONE]') { completed = true; doneMarker = true; return; }
    // Missing/malformed events cannot be silently dropped: that loses words.
    const obj = JSON.parse(payload);
    if (obj?.error) throw new Error('Translation stream returned an error');
    const choice = obj?.choices?.[0];
    assertComplete(choice?.finish_reason, 'translate:stream');
    if (choice?.finish_reason === 'stop') completed = true;
    const delta = choice?.delta?.content;
    if (typeof delta === 'string' && delta.length > 0) yield delta;
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      // Accept both standard LF and Windows/proxy CRLF, including separators
      // and multi-byte characters split across network chunks.
      let separator: RegExpExecArray | null;
      while ((separator = /\r\n\r\n|\n\n|\r\r/.exec(buffer))) {
        const raw = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);
        yield* parseEvent(raw);
        if (doneMarker) return;
      }
      if (!done) continue;
      if (buffer.trim()) yield* parseEvent(buffer);
      if (!completed) throw new Error('Translation stream ended before completion');
      return;
    }
  } finally {
    // Closing/abandoning the generator must also stop the HTTP body, not just
    // release a reader while the provider continues generating in background.
    try { await reader.cancel(); } catch { /* already closed / aborted */ }
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}
