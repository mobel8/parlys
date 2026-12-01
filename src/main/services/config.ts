import Store from 'electron-store';
import { Settings, DEFAULT_SETTINGS } from '../../shared/types';

/**
 * electron-store captures app.getPath('userData') synchronously in its
 * constructor. If the Store is built at module-load time, it runs
 * before main/index.ts has a chance to call app.setName('parlys'),
 * locking the settings file to %APPDATA%\Electron\ — a parallel tree
 * that drifts from the packaged app's %APPDATA%\parlys\.
 *
 * We defer construction to first use so app.setName() / app.setPath()
 * have already fired by the time the Store is created.
 */
let _store: Store<{ settings: Settings }> | null = null;
function store(): Store<{ settings: Settings }> {
  if (!_store) {
    _store = new Store<{ settings: Settings }>({
      name: 'parlys-settings',
      defaults: { settings: DEFAULT_SETTINGS },
    });
  }
  return _store;
}

/**
 * Migrate deprecated `mode` values to the current 4-mode set so users
 * who installed before the refactor don't end up with an unknown mode
 * that fails the validator on next transcribe.
 *
 * Mapping rationale:
 *   - email   → formal  (email = courteous register, minus greeting/closing)
 *   - meeting → natural (bullets are a format, not a tone; natural is safest)
 *   - summary → natural (length op, not a tone; natural preserves most content)
 *   - simple  → natural (plain vocabulary ≈ lightly-cleaned)
 */
const MODE_MIGRATION: Record<string, Settings['mode']> = {
  email: 'formal',
  meeting: 'natural',
  summary: 'natural',
  simple: 'natural',
};

/**
 * Latency-first migration (v1.4.0+) — rewrites a stale translateModel
 * value on existing installs to the new default.
 *
 * Why the rewrite instead of "just default": electron-store persists
 * the value as soon as the user hits "Save" anywhere in Settings,
 * which means pre-1.4 installs have `llama-3.3-70b-versatile` baked
 * into their JSON file. Without this migration they'd stay on the
 * slower 70b model forever — even after upgrading to 1.4 — because
 * their JSON overrides `DEFAULT_SETTINGS.translateModel`.
 *
 * 8b-instant translates FR↔EN, ES, DE short utterances with
 * indistinguishable quality at 1/3 the latency (benched on 10 phrases:
 * 70B p50=204 ms vs 8B p50=91 ms). Advanced users who WANT 70B can
 * still pick it manually from the dropdown after migration; only the
 * default moves.
 */
const TRANSLATE_MODEL_MIGRATION: Record<string, string> = {
  'llama-3.3-70b-versatile': 'llama-3.1-8b-instant',
};

/**
 * FR-baseline migration (v1.10.0) — one-shot reset of the language /
 * translator state to the deterministic baseline the user asked for:
 *
 *   - language 'auto' → 'fr'          (no more per-dictation drift)
 *   - shortcutInterpreter old default → '' (unbound — Ctrl+Shift+I is the
 *     DevTools shortcut of every browser/editor; as a SYSTEM-WIDE hotkey it
 *     silently flipped the translator while the user worked elsewhere)
 *   - translateTo → ''                (no automatic translation)
 *   - interpreterEnabled → false      (translator off until asked)
 *
 * Unlike the value-based migrations above, these target values ('auto', a
 * bound hotkey, a translate target) remain LEGITIMATE choices the user can
 * re-pick in Settings afterwards — so this must run exactly ONCE per
 * install, never on every boot. We record completion under a top-level
 * `appliedMigrations` store key (outside the `settings` object, so
 * sanitizeSettingsPatch can never touch it) and skip forever after.
 * Everything the user selects manually after this point persists untouched.
 */
const FR_BASELINE_MIGRATION = '2026-07-19-fr-baseline';
const LEGACY_INTERPRETER_HOTKEY = 'CommandOrControl+Shift+I';
let migrationsChecked = false;

function runOneShotMigrations(): void {
  if (migrationsChecked) return;
  migrationsChecked = true;
  try {
    const st: any = store();
    const done: string[] = st.get('appliedMigrations', []) || [];
    if (done.includes(FR_BASELINE_MIGRATION)) return;
    const s = st.get('settings', DEFAULT_SETTINGS) as Partial<Settings>;
    const patch: Partial<Settings> = {};
    if (s.language === 'auto' || s.language === undefined) patch.language = 'fr';
    if (s.shortcutInterpreter === LEGACY_INTERPRETER_HOTKEY || s.shortcutInterpreter === undefined) {
      patch.shortcutInterpreter = '';
    }
    if (s.translateTo) patch.translateTo = '';
    if (s.interpreterEnabled) patch.interpreterEnabled = false;
    if (Object.keys(patch).length > 0) {
      st.set('settings', { ...s, ...patch });
      console.log('[migration] fr-baseline applied:', JSON.stringify(patch));
    }
    st.set('appliedMigrations', [...done, FR_BASELINE_MIGRATION]);
  } catch (e) {
    // Never block settings reads on a migration hiccup — worst case the
    // legacy behaviour persists until the next boot retries it.
    migrationsChecked = false;
    console.warn('[migration] fr-baseline failed:', e);
  }
}

export function getSettings(): Settings {
  runOneShotMigrations();
  const s = (store() as any).get('settings', DEFAULT_SETTINGS) as Settings;
  // Merge defaults (in case of new fields added later)
  const merged: Settings = { ...DEFAULT_SETTINGS, ...s };
  // DEEP-merge the known nested objects — a shallow spread replaces them
  // wholesale, so an install that saved before a nested key was added would
  // lose that key (themeEffects → new effect reads as undefined→falsy;
  // ttsVoiceId → switching to a provider whose default voice wasn't persisted
  // yields an empty voiceId). This aligns loadSettings() with the deep-merge
  // the renderer bootstrap already does for the first paint.
  merged.themeEffects = { ...DEFAULT_SETTINGS.themeEffects, ...(s?.themeEffects || {}) };
  merged.ttsVoiceId = { ...DEFAULT_SETTINGS.ttsVoiceId, ...(s?.ttsVoiceId || {}) };
  merged.ttsApiKey = { ...DEFAULT_SETTINGS.ttsApiKey, ...(s?.ttsApiKey || {}) };
  // Env var fallback for Groq key
  if (!merged.groqApiKey && process.env.GROQ_API_KEY) {
    merged.groqApiKey = process.env.GROQ_API_KEY;
  }
  // Env var fallback for the Cerebras key (parallel to GROQ_API_KEY). Only
  // applied when Cerebras is the active provider so it can't accidentally
  // shadow an OpenAI / Anthropic key stored in the same llmApiKey field.
  if (!merged.llmApiKey && merged.llmProvider === 'cerebras' && process.env.CEREBRAS_API_KEY) {
    merged.llmApiKey = process.env.CEREBRAS_API_KEY;
  }
  // One-way mode migration — idempotent, only rewrites legacy strings.
  const migrated = MODE_MIGRATION[merged.mode as unknown as string];
  if (migrated) {
    merged.mode = migrated;
    try { (store() as any).set('settings.mode', migrated); } catch { /* ignore */ }
  }
  // Translate-model migration — idempotent, single-shot rewrite.
  const newModel = TRANSLATE_MODEL_MIGRATION[merged.translateModel];
  if (newModel) {
    merged.translateModel = newModel;
    try { (store() as any).set('settings.translateModel', newModel); } catch { /* ignore */ }
  }
  return merged;
}

export function setSettings(patch: Partial<Settings>): Settings {
  const current = getSettings();
  const next = { ...current, ...patch };
  // Settings IPC accepts partial nested objects. Preserve the sibling
  // values (including other providers' keys) when updating a single field.
  if (patch.themeEffects) next.themeEffects = { ...current.themeEffects, ...patch.themeEffects };
  if (patch.ttsVoiceId) next.ttsVoiceId = { ...current.ttsVoiceId, ...patch.ttsVoiceId };
  if (patch.ttsApiKey) next.ttsApiKey = { ...current.ttsApiKey, ...patch.ttsApiKey };
  (store() as any).set('settings', next);
  return next;
}
