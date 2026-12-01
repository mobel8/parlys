// Groq Whisper transcription engine.
// Uses the OpenAI-compatible audio/transcriptions endpoint hosted by Groq.
// Whisper-large-v3-turbo is near real-time (~200-400ms for a few seconds of audio).

import { Settings } from '../../shared/types';
import { retryDelay, waitForRetry } from '../services/retry';
import { ownedWav, speechMetaWithin, splitLongWav, WavChunk } from '../services/wav-chunks';

const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions';

/**
 * Default vocabulary-biasing prompts per language.
 *
 * IMPORTANT — we deliberately do NOT pack a wordlist here.
 *
 * Earlier versions of this file shipped a comma-separated technical
 * glossary ("Parlys, API, MCP, LLM, GPT, Claude, Anthropic, Groq…").
 * That was actively harmful: on trailing silence Whisper falls back on
 * the prompt's distribution to "continue" the utterance, and when the
 * distribution is a wordlist the model emits stuff like "Parlys API
 * MCP Groq" out of thin air. We saw this hallucination in production
 * on short clips with ~500 ms of post-speech silence.
 *
 * The fix is to keep the prompt as ONE natural sentence that demonstrates
 * style (punctuation, capitalisation, accents) without giving the model
 * a vocabulary list to draw from. Users who want brand-name biasing can
 * still set `settings.sttPrompt` — and they should write it as a
 * sentence, not a wordlist, for the same reason.
 *
 * Prompt MUST be in the same language as the audio, otherwise Whisper
 * code-switches to the prompt's language.
 */
const DEFAULT_PROMPTS: Record<string, string> = {
  fr: "Voici une dictée en français avec ponctuation, majuscules et accents corrects.",
  en: "Here is dictation in English with correct punctuation and capitalisation.",
  es: "Esta es una dictación en español con puntuación y mayúsculas correctas.",
  de: "Hier ist ein Diktat auf Deutsch mit korrekter Zeichensetzung und Großschreibung.",
  it: "Questa è una dettatura in italiano con punteggiatura e maiuscole corrette.",
  pt: "Esta é uma ditado em português com pontuação e maiúsculas corretas.",
};

export interface WhisperResult {
  text: string;
  language?: string;
}
interface ClipResult extends WhisperResult { words?: VerboseWord[]; }

/**
 * One segment of a Groq verbose_json response. Mirrors the OpenAI
 * /audio/transcriptions schema — fields can be missing if the model
 * didn't compute them, in which case we conservatively keep the
 * segment.
 */
interface VerboseSegment {
  id?: number;
  start?: number;
  end?: number;
  text?: string;
  /** Higher = model more confident this is silence/noise, not speech. */
  no_speech_prob?: number;
  /** Lower (more negative) = less confident in the decoded tokens. */
  avg_logprob?: number;
  /** Higher = more repetitive output (Whisper's classic loop hallucination). */
  compression_ratio?: number;
}

/** One word of a verbose_json response with timestamp_granularities=word. */
interface VerboseWord {
  word?: string;
  start?: number;
  end?: number;
}

/**
 * Client-side speech geometry forwarded from the renderer's speech gate.
 * Times in ms, same timeline as the shipped clip / Whisper timestamps.
 * See src/shared/speech-gate.ts::speechMetaFor.
 */
export interface ClientSpeechMeta {
  intervalsMs: Array<[number, number]>;
  endMs: number;
  startMs: number;
}

/**
 * Confidence thresholds for the verbose_json hallucination filter.
 *
 * Values come from the OpenAI Whisper paper §4 ("Robustness via
 * decoding heuristics") but slightly loosened so we keep faint but
 * real speech instead of clipping it. False-negative on a real word
 * is much worse for a dictation app than a stray "Merci d'avoir
 * regardé" that gets handed off to the regex scrubber downstream.
 *
 *   - no_speech_prob > 0.7    → segment is probably pure silence/noise
 *   - avg_logprob    < -1.2   → model very uncertain about the tokens
 *   - compression_ratio > 2.6 → text is repeating itself (looped)
 *   - no_speech_prob > 0.5 AND avg_logprob < -0.85 → the COMBO zone where
 *     noise-fed hallucinations live: each signal alone is too weak to act
 *     on, but "probably not speech" + "not confident in the tokens"
 *     together is (per the whisper-timestamped / WhisperX literature) a
 *     reliable hallucination signature. Real faint speech with a correct
 *     forced language decodes with logprob ≳ -0.6.
 *
 * A segment is filtered if AT LEAST ONE rule fires. We count the filter
 * as fail-open: if the field is missing (older API version, Groq decided
 * to omit it) we keep the segment.
 */
const NO_SPEECH_PROB_MAX = 0.7;
const AVG_LOGPROB_MIN = -1.2;
const COMPRESSION_RATIO_MAX = 2.6;
const COMBO_NO_SPEECH_MIN = 0.5;
const COMBO_LOGPROB_MAX = -0.85;

function isLowConfidence(seg: VerboseSegment): boolean {
  if (typeof seg.no_speech_prob === 'number' && seg.no_speech_prob > NO_SPEECH_PROB_MAX) return true;
  if (typeof seg.avg_logprob === 'number' && seg.avg_logprob < AVG_LOGPROB_MIN) return true;
  // High compression_ratio flags the decoder's LOOP failure — but it ALSO
  // fires on legitimately repetitive dictation (numbered lists, refrains):
  // measured live, a real spoken enumeration came back as one 17 s segment
  // with cr=4.43, no_speech=0.000, logprob=-0.31, and the old cr-only rule
  // DELETED it. A genuine loop decodes with degraded confidence, so cr only
  // kills a segment when the model is NOT confidently hearing speech
  // (no_speech ≥ 0.2 or logprob ≤ -0.5, or those signals are missing).
  if (typeof seg.compression_ratio === 'number' && seg.compression_ratio > COMPRESSION_RATIO_MAX) {
    const confidentSpeech =
      typeof seg.no_speech_prob === 'number' && seg.no_speech_prob < 0.2 &&
      typeof seg.avg_logprob === 'number' && seg.avg_logprob > -0.5;
    if (!confidentSpeech) return true;
  }
  if (
    typeof seg.no_speech_prob === 'number' && typeof seg.avg_logprob === 'number' &&
    seg.no_speech_prob > COMBO_NO_SPEECH_MIN && seg.avg_logprob < COMBO_LOGPROB_MAX
  ) return true;
  return false;
}

/**
 * Cross-check thresholds between Whisper timestamps and the CLIENT-side
 * speech geometry (speech-gate). Whisper's segment/word timestamps are
 * accurate to roughly ±0.3 s on clean speech, so every rule carries a
 * generous slop — a real word must never die to a timestamp jitter.
 *
 *   - INTERVAL_SLOP_MS   expands every client speech interval both ways
 *     before the overlap test; a segment overlapping NO expanded interval
 *     sits entirely inside client-measured silence → hallucination.
 *   - TAIL_SEG_SLOP_MS   a segment STARTING this far after the client's
 *     last speech instant is invented (the shipped clip physically ends
 *     ~320 ms after that instant).
 *   - WORD_TAIL_SLOP_MS  same idea per WORD — the surgical rule that kills
 *     "…ma vraie phrase. et n'oubliez pas de liker" tails where Whisper
 *     appends inventions to an otherwise-valid segment.
 */
const INTERVAL_SLOP_MS = 450;
const TAIL_SEG_SLOP_MS = 500;
const WORD_TAIL_SLOP_MS = 350;
/**
 * Words whose timestamp starts THIS far after the client-measured end of
 * speech are beyond the physical end of the shipped clip (trimmed ~320 ms
 * after the last speech instant): they literally cannot correspond to any
 * audio sample. They are cut UNCONDITIONALLY — no count/proportion guard —
 * because a "timestamp drift" can never move a real word past the end of
 * the file. This closes the perverse hole where a LONG fabricated tail
 * (> MAX_TAIL_WORDS_CUT words) tripped the safety guard and was kept
 * whole, i.e. the bigger the hallucination, the safer it was.
 */
const HARD_TAIL_MS = 1200;
/**
 * When the client gate measured almost no speech in the whole clip
 * (< SHORT_SPEECH_MS cumulative), the clip is a breath/click/ambient blip
 * that slipped past the energy gate. Whisper output on such clips is
 * hallucination-prone, so segments must clear a STRICTER no_speech bar
 * (NO_SPEECH_PROB_STRICT vs the normal 0.7). Real micro-utterances
 * ("OK.", "Oui merci") decode with no_speech_prob ≈ 0.0-0.1 and sail
 * through.
 */
const SHORT_SPEECH_MS = 600;
const NO_SPEECH_PROB_STRICT = 0.4;

function overlapsClientSpeech(
  segStartMs: number,
  segEndMs: number,
  intervals: Array<[number, number]>,
): boolean {
  for (const [s, e] of intervals) {
    if (segStartMs < e + INTERVAL_SLOP_MS && segEndMs > s - INTERVAL_SLOP_MS) return true;
  }
  return false;
}

export interface TranscribeOptions {
  /** Deadline per upload including retries, not for the full long dictation. */
  timeoutMs?: number;
  /** External cancellation / per-call deadline. */
  signal?: AbortSignal;
  /**
   * Client speech geometry — enables the timestamp cross-check rules in
   * applySegmentFilter (dictation pipeline only; interpreter/listener
   * don't send it and keep the historical behaviour).
   */
  speechMeta?: ClientSpeechMeta;
  /**
   * Cap on 429/5xx retries. Speculative calls pass 0: burning the rate
   * limit on a call the user may never commit is wrong — if it fails, the
   * classic path at stop-time retries as usual.
   */
  maxRetries?: number;
}

// After the first 429, both workers share the provider's cooldown.
// Reserve slots in arrival order so retries cannot starve behind new work.
class UploadPacer {
  private nextAt = 0;
  private spacingMs = 0;
  private turn: Promise<void> = Promise.resolve();

  rateLimited(waitMs: number) {
    this.nextAt = Math.max(this.nextAt, Date.now() + waitMs);
    this.spacingMs = Math.max(this.spacingMs, Math.min(waitMs, 3000));
  }

  async wait(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.spacingMs) return;
    const previous = this.turn;
    let release!: () => void;
    this.turn = new Promise<void>(resolve => { release = resolve; });
    try {
      await previous;
      while (this.nextAt > Date.now()) await waitForRetry(this.nextAt - Date.now(), signal);
      signal?.throwIfAborted();
      this.nextAt = Date.now() + this.spacingMs;
    } finally { release(); }
  }
}

type ClipOptions = Omit<TranscribeOptions, 'signal'> & { pacer?: UploadPacer };

export async function transcribeWithGroq(
  audio: Buffer,
  mimeType: string,
  settings: Settings,
  signal?: AbortSignal,
  opts?: Omit<TranscribeOptions, 'signal'>,
): Promise<WhisperResult> {
  if (!settings.groqApiKey) {
    throw new Error(
      'Clé API Groq manquante. Ouvrez Paramètres et collez votre clé (gsk_...).',
    );
  }
  signal?.throwIfAborted();

  const chunks = splitLongWav(audio, opts?.speechMeta);
  if (chunks) {
    const pacer = new UploadPacer();
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const results: ClipResult[] = new Array(chunks.length);
    let next = 0;
    const worker = async () => {
      while (next < chunks.length) {
        controller.signal.throwIfAborted();
        const index = next++;
        const chunk = chunks[index];
        // Call the single-clip implementation: an unusually long unbroken
        // phrase must not recursively partition or create more workers.
        results[index] = await transcribeClipWithGroq(chunk.audio, 'audio/wav', settings,
          controller.signal, { ...opts, speechMeta: chunk.speechMeta, pacer });
      }
    };
    try {
      await Promise.all([worker(), worker()]);
      const languages = results.map((r) => r.language).filter((lang): lang is string => !!lang);
      const language = languages.sort((a, b) => languages.filter((l) => l === b).length - languages.filter((l) => l === a).length)[0];
      const parts: string[] = [];
      // A quiet cut is independent. Only re-decode an overlapping run
      // when its word timings cannot establish a reliable shared seam.
      for (let start = 0; start < chunks.length;) {
        let end = start + 1;
        while (end < chunks.length && chunks[end].startMs < chunks[end - 1].endMs) end++;
        const merged = end === start + 1 ? results[start].text :
          mergeChunkTranscripts(results.slice(start, end), chunks.slice(start, end), opts?.speechMeta);
        if (merged !== null) {
          parts.push(merged);
        } else {
          // Decode disjoint pairs so a disputed boundary is heard in
          // context, without guessing which transcript words to discard.
          // Two cores stay below 54 s / 21 MB at all supported rates.
          for (let i = start; i < end; i += 2) {
            const pair = chunks.slice(i, Math.min(i + 2, end));
            const first = pair[0], last = pair[pair.length - 1];
            const startMs = first.startMs + (first.ownership?.startMs ?? 0);
            const endMs = last.ownership ? last.startMs + last.ownership.endMs : last.endMs;
            const recovered = await transcribeClipWithGroq(ownedWav(pair), 'audio/wav', settings,
              controller.signal, { ...opts, speechMeta: speechMetaWithin(opts?.speechMeta, startMs, endMs), pacer });
            parts.push(recovered.text);
          }
        }
        start = end;
      }
      return { text: parts.filter(Boolean).join(' '), language };
    } catch (error) {
      // No partial dictation escapes, and failed/cancelled uploads stop siblings.
      controller.abort(error);
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
  return transcribeClipWithGroq(audio, mimeType, settings, signal, opts);
}

/** Reconcile shared spoken words, rather than trusting two drifting clocks. */
function mergeChunkTranscripts(results: ClipResult[], chunks: WavChunk[], speechMeta?: ClientSpeechMeta): string | null {
  const starts = results.map(() => 0);
  const ends = results.map((r) => r.text.length);
  const lex = (text: string) => (text.match(/[\p{L}\p{N}]/gu) || []).join('').toLowerCase();
  const tokens = results.map((result, index) => {
    const words = result.words || [];
    const aligned = words.map((w) => lex(w.word || '')).join('') === lex(result.text);
    let position = 0, wordIndex = 0, wordEnd = words.length ? lex(words[0].word || '').length : 0;
    return [...result.text.matchAll(/[\p{L}\p{N}]+/gu)].map((match) => {
      while (wordIndex < words.length - 1 && position >= wordEnd) wordEnd += lex(words[++wordIndex].word || '').length;
      const word = words[wordIndex];
      const time = aligned && typeof word?.start === 'number' && typeof word?.end === 'number'
        ? chunks[index].startMs + (word.start + word.end) * 500 : undefined;
      position += match[0].toLowerCase().length;
      return { text: match[0].toLowerCase(), index: match.index!, time };
    });
  });
  for (let i = 1; i < chunks.length; i++) {
    if (chunks[i].startMs >= chunks[i - 1].endMs) continue;
    const left = tokens[i - 1], right = tokens[i];
    const overlapStart = chunks[i].startMs, overlapEnd = chunks[i - 1].endMs;
    // A noisy but unvoiced pause need not share any words. Client speech
    // intervals can prove this; absence of provider words alone cannot.
    if (speechMeta?.intervalsMs.length && !speechMeta.intervalsMs.some(([s, e]) =>
      s < overlapEnd + 450 && e > overlapStart - 450)) continue;
    const inOverlap = (time: number | undefined) => time === undefined || (time >= overlapStart - 1000 && time <= overlapEnd + 1000);
    let best: { a: number; b: number; length: number; drift: number } | undefined;
    for (let a = Math.max(0, left.length - 40); a < left.length; a++) {
      if (left[a].index < starts[i - 1] || !inOverlap(left[a].time)) continue;
      for (let b = 0; b < Math.min(40, right.length); b++) {
        if (!inOverlap(right[b].time) || left[a].time === undefined || right[b].time === undefined) continue;
        const drift = left[a].time !== undefined && right[b].time !== undefined ? Math.abs(left[a].time! - right[b].time!) : 0;
        if (drift > 1500) continue;
        let length = 0;
        while (a + length < left.length && b + length < right.length
          && left[a + length].text === right[b + length].text) length++;
        const reliable = length >= 2 || (length === 1 && /^\d+$/.test(left[a].text)
          && left[a].time !== undefined && right[b].time !== undefined && drift < 1000);
        // A longer repeated refrain must not win by matching a different
        // occurrence: acoustic time agreement outweighs a few extra tokens.
        if (reliable && (!best || length / (1 + drift / 100) > best.length / (1 + best.drift / 100))) best = { a, b, length, drift };
      }
    }
    if (!best) return null;
    const seam = Math.floor(best.length / 2);
    ends[i - 1] = left[best.a + seam].index;
    starts[i] = right[best.b + seam].index;
  }
  return results.map((result, i) => result.text.slice(starts[i], ends[i]).trim()).filter(Boolean).join(' ');
}

async function transcribeClipWithGroq(
  audio: Buffer,
  mimeType: string,
  settings: Settings,
  signal?: AbortSignal,
  opts?: ClipOptions,
): Promise<ClipResult> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('Transcription trop lente : le service ne répond pas. Réessayez.')), opts?.timeoutMs ?? 60_000);
  try {
    return await transcribeClipRequestWithGroq(audio, mimeType, settings, controller.signal, opts);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function transcribeClipRequestWithGroq(
  audio: Buffer,
  mimeType: string,
  settings: Settings,
  signal?: AbortSignal,
  opts?: ClipOptions,
): Promise<ClipResult> {

  // Infer a filename extension from the mime type. Groq rejects unknown names.
  const ext = mimeToExt(mimeType);
  const filename = `audio.${ext}`;

  // Resolve vocabulary/style biasing once per clip. Matching this text is
  // never grounds to delete speech: custom vocabulary is meant to be spoken.
  const promptLangOuter = (settings.language || '').toLowerCase();
  const customPromptOuter = (settings as any).sttPrompt as string | undefined;
  const activePrompt = customPromptOuter && customPromptOuter.trim()
    ? customPromptOuter.trim()
    : (promptLangOuter && DEFAULT_PROMPTS[promptLangOuter]) || '';

  // A multipart FormData body is consumed when sent, so build a fresh one
  // per attempt (cheap — the audio buffer is just re-wrapped in a Blob).
  const buildForm = (): FormData => {
    const form = new FormData();
    // Convert Node Buffer to a Uint8Array backed by a plain ArrayBuffer
    // (avoids TS complaint about SharedArrayBuffer in newer @types/node).
    const ab = new ArrayBuffer(audio.length);
    new Uint8Array(ab).set(audio);
    const blob = new Blob([ab], { type: mimeType });
    form.append('file', blob, filename);
    form.append('model', settings.sttModel || 'whisper-large-v3-turbo');
    // verbose_json gives us per-segment no_speech_prob / avg_logprob /
    // compression_ratio — the three signals we use to drop hallucinated
    // segments. Cost is negligible (~5% bigger response payload).
    form.append('response_format', 'verbose_json');
    // Word-level timestamps power the tail-word hallucination cut (drop
    // words that "start" after the client measured end-of-speech). Groq
    // returns BOTH words and segments when both granularities are asked
    // (verified live 2026-07-10); the payload grows by a few hundred bytes.
    form.append('timestamp_granularities[]', 'word');
    form.append('timestamp_granularities[]', 'segment');
    // temperature=0 = pure greedy decoding, no sampling fallback. This is
    // the SAFER setting against hallucinations; the OpenAI default of
    // temperature-fallback can decode louder hallucinations on a silent
    // input because it re-samples until logprob comes up.
    form.append('temperature', '0');
    if (settings.language && settings.language !== 'auto') {
      form.append('language', settings.language);
    }
    // Vocabulary biasing — see DEFAULT_PROMPTS above for the why. Resolved
    // once as `activePrompt` (outer scope).
    if (activePrompt) form.append('prompt', activePrompt);
    return form;
  };

  // Retry transient rate-limits (429) and 5xx with exponential back-off,
  // honouring Groq's "try again in Xs" hint when present. A 429 is usually
  // the per-MINUTE limit, which a short wait clears — this turns what used
  // to be a hard "transcription failed" error into a brief, invisible pause.
  // Non-retryable 4xx (bad key, bad audio) still throw immediately. NOTE: a
  // per-DAY quota exhaustion also returns 429 but won't clear in seconds —
  // retries will be exhausted and it throws, as before (see OpenAI/local STT).
  // First retry at 350 ms (not 1 s) so a transient single-minute 429 blip
  // clears near-invisibly on the interactive dictation path. A genuine
  // sustained rate-limit that supplies a "try again in Xs" hint is still
  // honoured via Math.max below.
  const backoffAll = [350, 1200, 3000];
  const backoff = typeof opts?.maxRetries === 'number'
    ? backoffAll.slice(0, Math.max(0, opts.maxRetries))
    : backoffAll;
  for (let attempt = 0; attempt <= backoff.length; attempt++) {
    await opts?.pacer?.wait(signal);
    signal?.throwIfAborted();
    let res: Response;
    let body: string;
    try {
      res = await fetch(GROQ_ENDPOINT, {
        method: 'POST',
        headers: { Authorization: `Bearer ${settings.groqApiKey}`, Connection: 'keep-alive' },
        body: buildForm(),
        signal,
      });
      body = await res.text();
    } catch (error) {
      signal?.throwIfAborted();
      // Fetch reports transport failures as TypeError, including a socket
      // closing while reading a nominally successful response.
      if (!(error instanceof TypeError) || attempt === backoff.length) throw error;
      await waitForRetry(backoff[attempt], signal);
      continue;
    }

    if (res.ok) {
      const data = JSON.parse(body) as {
        text?: string;
        language?: string;
        segments?: VerboseSegment[];
        words?: VerboseWord[];
      };
      if (typeof data?.text !== 'string' && !data?.segments?.some(seg => typeof seg?.text === 'string')) {
        throw new Error('Réponse de transcription incomplète. Réessayez.');
      }
      const cleanText = applySegmentFilter(data, opts?.speechMeta, activePrompt);
      // Normalise Whisper's language to an ISO-639-1 code at the source.
      // Groq returns the full name ("french", "english"), which then leaked
      // into history badges ("FRENCH"), CSV/MD exports, and byLanguage stats.
      // Storing the code keeps every downstream consumer consistent.
      return { text: cleanText, language: normalizeLangToISO(data.language), words: data.words };
    }

    // If the request was aborted (per-call timeout fired, or a newer utterance
    // superseded this one), stop retrying and surface the abort immediately —
    // retrying an aborted request would just burn the whole deadline again.
    if (signal?.aborted) {
      throw (signal as any).reason ?? new Error('aborted');
    }
    const retryable = res.status === 429 || (res.status >= 500 && res.status < 600);
    if (!retryable || attempt === backoff.length) {
      // Map known statuses to actionable French messages. The raw provider
      // body stays in the console for diagnostics, but the user sees
      // something they can act on instead of "Groq 429 Too Many R…".
      console.error(`[whisper] Groq ${res.status} ${res.statusText} — ${body.slice(0, 300)}`);
      throw new Error(friendlyGroqError(res.status, res.statusText));
    }

    const wait = retryDelay(backoff[attempt], res, body);
    if (res.status === 429) opts?.pacer?.rateLimited(wait);
    console.warn(`[whisper] Groq ${res.status} — retry ${attempt + 1}/${backoff.length} in ${wait}ms`);
    // Abortable back-off: a supersede/timeout during the sleep rejects
    // immediately instead of burning the remaining wait before the next
    // fetch observes the aborted signal.
    await waitForRetry(wait, signal);
  }
  // Unreachable (the loop either returns or throws), but satisfies the type checker.
  throw new Error('Groq transcription failed after retries');
}

/** Map a Groq/Whisper status to an actionable French error message. */
function friendlyGroqError(status: number, statusText: string): string {
  if (status === 401 || status === 403) {
    return 'Clé API Groq invalide ou révoquée. Vérifiez-la dans Paramètres.';
  }
  if (status === 429) {
    return 'Limite de requêtes Groq atteinte (quota). Réessayez plus tard ou utilisez une autre clé.';
  }
  if (status === 413) {
    return 'Audio trop long pour Groq. Dictez des segments plus courts.';
  }
  if (status >= 500) {
    return 'Service Groq temporairement indisponible. Réessayez dans un instant.';
  }
  return `Erreur Groq (${status} ${statusText}). Réessayez ou vérifiez votre clé dans Paramètres.`;
}

/**
 * Whisper/Groq returns the full English language NAME ("french"). Map it to
 * an ISO-639-1 code so badges/exports/stats stay short and consistent. Pass
 * through anything already short (≤3 chars = already a code) or unknown.
 */
const LANG_NAME_TO_ISO: Record<string, string> = {
  french: 'fr', english: 'en', spanish: 'es', german: 'de', italian: 'it',
  portuguese: 'pt', dutch: 'nl', polish: 'pl', russian: 'ru', japanese: 'ja',
  chinese: 'zh', korean: 'ko', arabic: 'ar', turkish: 'tr', hindi: 'hi',
  swedish: 'sv', norwegian: 'no', danish: 'da', finnish: 'fi', greek: 'el',
  czech: 'cs', romanian: 'ro', hungarian: 'hu', ukrainian: 'uk', catalan: 'ca',
};
function normalizeLangToISO(lang?: string): string | undefined {
  if (!lang) return lang;
  const l = lang.trim().toLowerCase();
  if (l.length <= 3) return l; // already an ISO code
  return LANG_NAME_TO_ISO[l] || l;
}

/**
 * Build the final text from a verbose_json response, dropping any
 * segment whose confidence signals flag it as a hallucination
 * (`isLowConfidence`) — and, when the CLIENT speech geometry is
 * available (`meta`), dropping segments/words whose timestamps land
 * where the client measured silence.
 *
 * Falls back to the response's `text` field ONLY when segments are
 * absent (older API versions / stripped responses).
 *
 * When segments ARE present and EVERY one of them is dropped, the
 * answer is the empty string — FAIL-CLOSED. This used to fall back
 * to the full text "for the regex scrubber", which is exactly how a
 * silence-only clip became a pasted "Merci." : the model itself said
 * no_speech on every segment, but the hallucinated token wasn't in the
 * regex bank (bare "merci" can't be — it's legitimate dictation), so
 * the fail-open path shipped it to the user's cursor. When the model
 * flags everything it produced as silence/noise, believe it.
 *
 * TIMESTAMP CROSS-CHECK (meta present — dictation pipeline only):
 *   1. SEGMENT rule — a segment overlapping NO client speech interval
 *      (each expanded ±INTERVAL_SLOP_MS) sits entirely inside measured
 *      silence: dropped. Catches inventions during mid-dictation pauses.
 *   2. TAIL-SEGMENT rule — a segment STARTING > endMs+TAIL_SEG_SLOP_MS is
 *      beyond the physical end of shipped audio (the clip stops ~320 ms
 *      after the last word): dropped.
 *   3. TAIL-WORD rule — the surgical one. Whisper often APPENDS invented
 *      words to the final, otherwise-valid segment ("…ma phrase. Merci.").
 *      Word-level timestamps expose them: every trailing word whose start
 *      is > endMs+WORD_TAIL_SLOP_MS gets cut from the final text. Guarded:
 *      never cuts more than MAX_TAIL_WORDS_CUT or >60% of the tokens (a
 *      global timestamp drift must not shred a real dictation).
 *
 * Exported for the unit-test harness (scripts/test-hallucination-filter.js).
 */
const MAX_TAIL_WORDS_CUT = 12;

export function applySegmentFilter(
  data: {
    text?: string;
    segments?: VerboseSegment[];
    words?: VerboseWord[];
  },
  meta?: ClientSpeechMeta,
  _promptText?: string,
): string {
  const fallback = (data.text || '').trim();
  if (!Array.isArray(data.segments) || data.segments.length === 0) {
    return fallback;
  }
  const hasMeta = !!(meta && Array.isArray(meta.intervalsMs) && meta.intervalsMs.length > 0
    && typeof meta.endMs === 'number' && meta.endMs > 0);
  // Cumulative client-measured speech — very short = a breath/click/ambient
  // blip that slipped past the energy gate; hold segments to a stricter
  // no_speech bar on such clips (see NO_SPEECH_PROB_STRICT).
  const clientSpeechMs = hasMeta
    ? meta!.intervalsMs.reduce((a, [s, e]) => a + Math.max(0, e - s), 0)
    : Number.POSITIVE_INFINITY;
  const strictNoSpeech = hasMeta && clientSpeechMs < SHORT_SPEECH_MS;
  const kept: VerboseSegment[] = [];
  let droppedCount = 0;
  const drop = (seg: VerboseSegment, why: string) => {
    droppedCount += 1;
    console.log(
      `[whisper] dropped segment (${why}) ` +
      `t=[${seg.start?.toFixed(2) ?? '?'}-${seg.end?.toFixed(2) ?? '?'}s] ` +
      `no_speech=${seg.no_speech_prob?.toFixed(3) ?? '?'} ` +
      `logprob=${seg.avg_logprob?.toFixed(3) ?? '?'} ` +
      `cr=${seg.compression_ratio?.toFixed(2) ?? '?'}`,
    );
  };
  for (const seg of data.segments) {
    if (!seg || typeof seg.text !== 'string') continue;
    if (isLowConfidence(seg)) { drop(seg, 'low-confidence'); continue; }
    // Prompt overlap and repetition alone are not evidence of hallucination:
    // vocabulary supplied to Whisper is precisely what the user may dictate.
    if (strictNoSpeech && typeof seg.no_speech_prob === 'number'
      && seg.no_speech_prob > NO_SPEECH_PROB_STRICT) {
      drop(seg, `no-speech-strict (client speech ${Math.round(clientSpeechMs)}ms)`); continue;
    }
    if (hasMeta && typeof seg.start === 'number') {
      const segStartMs = seg.start * 1000;
      const segEndMs = typeof seg.end === 'number' ? seg.end * 1000 : segStartMs;
      if (segStartMs > meta!.endMs + TAIL_SEG_SLOP_MS) { drop(seg, 'starts-after-speech-end'); continue; }
      if (!overlapsClientSpeech(segStartMs, segEndMs, meta!.intervalsMs)) {
        drop(seg, 'inside-client-silence'); continue;
      }
    }
    kept.push(seg);
  }
  if (kept.length === 0) {
    if (droppedCount > 0) {
      console.warn(
        `[whisper] every segment (${droppedCount}) was dropped → returning EMPTY`,
      );
      return '';
    }
    // No segment carried usable text at all (all missing/typeless) —
    // treat like a segment-less response.
    return fallback;
  }
  // The response text retains the provider's punctuation and word boundaries.
  // Some providers omit leading spaces in segments ("Bonjour" + "Paul").
  let text = droppedCount === 0 && fallback
    ? fallback
    : kept.map((s) => s.text!.trim()).join(' ').trim();

  // TAIL-WORD rule — only with client geometry AND word timestamps.
  if (hasMeta && Array.isArray(data.words) && data.words.length > 0 && text) {
    text = cutTailWords(text, kept, data.words, meta!);
  }
  return text;
}

/**
 * Cut trailing words whose word-level timestamp starts after the client
 * measured end-of-speech (+slop). Operates on whitespace tokens of the
 * KEPT text; only words belonging to kept segments are considered (words
 * of dropped segments are already gone from the text).
 */
function cutTailWords(
  text: string,
  keptSegments: VerboseSegment[],
  words: VerboseWord[],
  meta: ClientSpeechMeta,
): string {
  const cutoffMs = meta.endMs + WORD_TAIL_SLOP_MS;
  const hardCutoffMs = meta.endMs + HARD_TAIL_MS;
  // Words inside any kept segment's span (±200 ms tolerance on both ends —
  // Groq word/segment boundaries disagree by a few 10s of ms routinely).
  const spans = keptSegments
    .filter((s) => typeof s.start === 'number')
    .map((s) => [
      (s.start as number) * 1000 - 200,
      (typeof s.end === 'number' ? s.end : (s.start as number)) * 1000 + 200,
    ] as [number, number]);
  const inKept = (w: VerboseWord) => {
    if (typeof w.start !== 'number') return false;
    const ms = w.start * 1000;
    return spans.some(([a, b]) => ms >= a && ms <= b);
  };
  const keptWords = words.filter(inKept);
  if (keptWords.length === 0) return text;

  // Trailing words past the SOFT cutoff, and among them how many sit past
  // the HARD cutoff (physically beyond the end of the shipped audio).
  let trailing = 0;
  let trailingHard = 0;
  for (let i = keptWords.length - 1; i >= 0; i--) {
    const w = keptWords[i];
    if (typeof w.start === 'number' && w.start * 1000 > cutoffMs) {
      trailing++;
      if (w.start * 1000 > hardCutoffMs) trailingHard++;
    } else break;
  }
  if (trailing === 0) return text;

  // Whisper words are NOT whitespace tokens: "l'" + "équipe" can be one
  // visible word, and Chinese/Japanese have no spaces. Align the actual
  // lexical characters before cutting; if the provider's words and text
  // disagree, do not guess which user content to delete.
  const lexical = (s: string) => (s.match(/[\p{L}\p{N}]/gu) || []).join('').toLowerCase();
  const wordText = keptWords.map((w) => typeof w.word === 'string' ? lexical(w.word) : '');
  if (wordText.some((w) => !w) || wordText.join('') !== lexical(text)) return text;
  // Safety bounds for the SOFT band only: a GLOBAL timestamp drift (rare,
  // odd audio) must never shred a real dictation — cutting half the tokens
  // means Whisper's timeline and the client's fundamentally disagree.
  //
  // The bound does NOT protect words past the HARD cutoff: those claim to
  // start > HARD_TAIL_MS after the measured end of speech, i.e. beyond the
  // physical end of the trimmed clip — no real word can live there, however
  // many of them there are. (Before this, a >MAX_TAIL_WORDS_CUT fabricated
  // tail tripped the guard and was kept WHOLE — the bigger the
  // hallucination, the safer it was.)
  const guardTripped = trailing >= keptWords.length || trailing > MAX_TAIL_WORDS_CUT || trailing * 2 >= keptWords.length;
  let toCut = trailing;
  if (guardTripped) {
    if (trailingHard > 0 && trailingHard < keptWords.length) {
      toCut = trailingHard;
      console.warn(
        `[whisper] tailcut guard tripped (${trailing}/${keptWords.length} words) — ` +
        `hard-cutting only the ${trailingHard} word(s) beyond speechEnd+${HARD_TAIL_MS}ms (impossible audio)`,
      );
    } else {
      console.warn(
        `[whisper] tailcut SKIPPED (guard): ${trailing} trailing word(s) beyond ` +
        `speechEnd+${WORD_TAIL_SLOP_MS}ms of ${keptWords.length} words`,
      );
      return text;
    }
  }
  const suffixLength = wordText.slice(wordText.length - toCut).join('').length;
  const characters = [...text.matchAll(/[\p{L}\p{N}]/gu)];
  let remaining = suffixLength;
  let cutAt = text.length;
  for (let i = characters.length - 1; i >= 0 && remaining > 0; i--) {
    remaining -= characters[i][0].toLowerCase().length;
    cutAt = characters[i].index!;
  }
  const keptText = text.slice(0, cutAt)
    .replace(/[\s,;:]+$/, '');
  console.log(
    `[whisper] tailcut dropped ${toCut} trailing word(s) starting after ` +
    `speechEnd+${toCut === trailing ? WORD_TAIL_SLOP_MS : HARD_TAIL_MS}ms (client endMs=${meta.endMs})`,
  );
  return keptText;
}

function mimeToExt(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes('webm')) return 'webm';
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('mp4')) return 'mp4';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('wav')) return 'wav';
  if (m.includes('m4a')) return 'm4a';
  if (m.includes('flac')) return 'flac';
  return 'webm';
}
