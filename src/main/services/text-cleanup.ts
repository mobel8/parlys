/**
 * Text-only cleanup must preserve what was dictated. A sign-off, subtitle
 * credit or repeated word can be real speech: matching a phrase cannot prove
 * a hallucination. The audio gate and Whisper confidence/timestamps provide
 * that evidence upstream. Tone modes perform the requested rewriting later.
 */

// Only used when a caller explicitly requests filler removal. Ordinary words
// such as Portuguese "é", Spanish "este/pues" and French "hein" carry meaning.
const FILLERS: Record<string, string[]> = {
  fr: ['euh', 'euhh', 'euhhh', 'heu', 'heuh', 'hmm', 'mmh', 'mmmh'],
  en: ['um', 'umm', 'ummm', 'uh', 'uhh', 'uhhh', 'uhm', 'hmm'],
  es: ['ehm'],
  de: ['äh', 'ähm', 'hmm'],
  it: ['ehm'],
  pt: ['éh'],
};

const FILLER_REGEX_CACHE = new Map<string, RegExp>();

/** Optional formatting operation; never applied implicitly to raw dictation. */
export function stripFillers(text: string, lang?: string): string {
  if (!text || !text.trim()) return text;
  const code = (lang || '').toLowerCase().slice(0, 2);
  const tokens = FILLERS[code];
  if (!tokens) return text;
  let pattern = FILLER_REGEX_CACHE.get(code);
  if (!pattern) {
    pattern = new RegExp(
      `(?<![\\p{L}\\p{N}'’\\-])(?:${tokens.join('|')})(?![\\p{L}\\p{N}'’\\-])[ \\t]*[,;]?[ \\t]*`,
      'giu',
    );
    FILLER_REGEX_CACHE.set(code, pattern);
  }
  const out = text.replace(pattern, ' ');
  if (out === text) return text;
  // Repair only whitespace/comma artifacts of the deletion. Never normalize
  // decimals, ellipses, expressive punctuation or paragraph boundaries.
  return out.replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([,.])/g, '$1')
    .replace(/,[ \t]*([,.!?…])/g, '$1')
    .replace(/^[ \t,;]+/, '')
    .trim();
}

/**
 * Kept for callers of the earlier API. Lexical blacklists cannot distinguish
 * "Merci d'avoir regardé mon dossier" from a decoder invention, so they must
 * not delete either without acoustic evidence.
 */
export function stripWhisperHallucinations(text: string, _lang?: string): string {
  return text;
}

/** Preserve every word; LLM modes explicitly handle requested tone changes. */
export function cleanupTranscription(text: string, _lang?: string): string {
  return text.trim();
}
