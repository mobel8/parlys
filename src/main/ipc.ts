import { ipcMain, clipboard, app, dialog, BrowserWindow } from 'electron';
import { randomUUID } from 'crypto';
import { writeFile } from 'fs/promises';
import {
  IPC, TranscribeRequest, TranscribeResponse, InterpretResponse, InterpretChunkEvent,
  Settings, VoiceInfo, TTSProvider, HistoryEntry,
} from '../shared/types';
import { getSettings, setSettings } from './services/config';
import { transcribeWithGroq } from './engines/whisper';
import { postProcess, translateText, streamTranslate, prewarmGroq, prewarmLlm } from './engines/llm';
import { cleanupTranscription } from './services/text-cleanup';
import { streamTTS } from './engines/tts';
import { listVoices } from './engines/tts/catalog';
import { prewarmCartesia } from './engines/tts/cartesia';
import {
  listHistory,
  addHistory,
  deleteHistory,
  clearHistory,
  togglePinHistory,
  getUsageStats,
  exportHistory,
} from './services/history';
import { injectText, copyToClipboard } from './services/injection';
import { applyReplacements, wordCount } from './services/replacements';
import { abortableSignal } from './services/abort';
import { reRegisterShortcuts } from './shortcuts';
import { checkForUpdates, installAndRestart, getUpdaterState } from './updater';
import {
  sanitizeSettingsPatch,
  validateHistoryId,
  validateExportFormat,
  validateTranscribeRequest,
  validateInterpretRequest,
  validateText,
  validateSpeakRequest,
  validateListenerTranscribeRequest,
  validateHistoryEntry,
  validateTranscribeCommitRequest,
  sanitizeInjectionText,
} from './services/validate';

// An explicit 'auto' must stay automatic on EVERY utterance. Reusing a
// previous detection as a forced Whisper language corrupts bilingual audio.
function sourceLanguage(requested: string | undefined, settings: Settings): string {
  return requested || settings.language || 'auto';
}

function transcriptionSettingsKey(settings: Settings): string {
  return JSON.stringify([
    settings.language, settings.mode, settings.translateTo, settings.sttModel,
    settings.sttPrompt, settings.groqApiKey, settings.llmEnabled,
    settings.llmProvider, settings.llmModel, settings.llmApiKey,
    settings.translateModel, settings.replacementsEnabled, settings.replacements,
  ]);
}

/**
 * Per-stage deadlines for external (STT / LLM / TTS) calls.
 *
 * Before this, every external fetch ran with NO timeout: a stalled upstream
 * (Groq/Cartesia holding the socket open without sending bytes) hung the IPC
 * handler forever, and the streaming handlers never emitted their done
 * sentinel so the renderer's MediaSource leaked. These are GENEROUS on
 * purpose — a slow-but-valid call (large audio, a cold 70B model, a long
 * translation) must never trip the deadline. They exist only to bound a
 * truly-dead connection. Tune up if real calls ever legitimately exceed them.
 *
 * NOTE (streaming refinement, future): INTERPRET/SPEAK use a SINGLE per-stage
 * deadline covering the whole stream. A nicer model would reset the deadline
 * on every received chunk (so a long-but-healthy stream can't trip it) — left
 * out here to keep the change minimal; the generous value makes it a non-issue
 * in practice for utterance-length audio.
 */
const STT_TIMEOUT_MS = 60_000; // Whisper transcription (incl. up to 3 back-offs).
const LLM_TIMEOUT_MS = 90_000; // post-process / translate (streaming or one-shot).
const TTS_TIMEOUT_MS = 60_000; // full TTS stream for one utterance/sentence.

/**
 * In-flight abort controllers for the STREAMING handlers (#6). When a NEW
 * interpret/speak request arrives we abort the PREVIOUS one with reason
 * 'superseded' so its still-running fetch stops wasting credits and we don't
 * hear two utterances overlap. Each handler clears its slot in `finally` iff
 * it is still the current owner (a newer request may have already replaced it).
 */
let currentInterpretAbort: AbortController | null = null;
let currentSpeakAbort: AbortController | null = null;

interface ContinuousInterpretQueue {
  tail: Promise<void>;
  pending: number;
  bytes: number;
}
const continuousInterpretQueues = new Map<number, ContinuousInterpretQueue>();
const MAX_CONTINUOUS_PHRASES = 32;
const MAX_CONTINUOUS_QUEUED_BYTES = 32 * 1024 * 1024;

/**
 * Distinguish a "superseded" abort (a newer request quietly replaced this
 * one — the renderer should just finish the phrase, NO error) from a timeout
 * or genuine failure (the UI should warn). Keyed off the reason we pass to
 * controller.abort('superseded').
 */
function isSupersededReason(reason: unknown): boolean {
  return reason === 'superseded'
    || (typeof reason === 'object' && reason !== null && (reason as any).message === 'superseded');
}

// ---------------------------------------------------------------------
// SPECULATIVE TRANSCRIPTION registry.
//
// While the user is still recording, the renderer detects end-of-utterance
// silence and fires TRANSCRIBE with { speculative: true, specId }: the full
// pipeline runs (Whisper + cleanup + replacements + translation + LLM mode)
// but with ZERO side effects, and the in-flight/finished result is parked
// here. When the user presses stop without having spoken again, the
// renderer sends TRANSCRIBE_COMMIT { specId }: we await the parked promise
// (usually already resolved — the network round-trip happened during the
// user's natural end-of-utterance pause) and apply the side effects
// (clipboard + paste + history). Perceived stop→paste latency collapses
// from ~350-800 ms (Whisper+LLM) to the few ms of the commit IPC.
//
// Consistency: the speculated clip is byte-identical to what stop() would
// ship for the same utterance (same gate/trim/encode path, and the commit
// only happens when the speech end did not move) — so speculation can never
// paste something different from what the classic path would have pasted.
//
// Hygiene: ONE dictation at a time — a new speculative call aborts every
// older entry, a classic transcription aborts them all, entries expire
// after SPEC_TTL_MS. Speculative Whisper calls run with maxRetries=0 so a
// 429 never burns the rate limit on a result the user may never commit.
// ---------------------------------------------------------------------
interface PipelineResult {
  response: TranscribeResponse;
  final: string;
  historyEntry: HistoryEntry | null;
}
interface SpecEntry {
  promise: Promise<PipelineResult>;
  abort: AbortController;
  createdAt: number;
  ownerId: number;
  settingsKey: string;
  committing: boolean;
}
const specRegistry = new Map<string, SpecEntry>();
const SPEC_TTL_MS = 120_000;

function abortSpecEntries(reason: string): void {
  for (const [id, e] of specRegistry) {
    try { e.abort.abort('superseded'); } catch { /* already settled */ }
    specRegistry.delete(id);
    console.log(`[transcribe] spec ${id} discarded (${reason})`);
  }
}

function purgeExpiredSpecs(): void {
  const now = Date.now();
  for (const [id, e] of specRegistry) {
    if (now - e.createdAt > SPEC_TTL_MS) {
      try { e.abort.abort('expired'); } catch { /* already settled */ }
      specRegistry.delete(id);
    }
  }
}

export function registerIpc(): void {
  ipcMain.handle(IPC.GET_SETTINGS, (): Settings => getSettings());
  ipcMain.handle(IPC.SET_SETTINGS, (_e, patch: unknown) => {
    const sanitized = sanitizeSettingsPatch(patch);
    const before = getSettings();
    const next = setSettings(sanitized);
    // Re-register global accelerators if any shortcut-related field
    // changed. Without this the user has to restart the app for a new
    // hotkey to take effect — surprising and easy to miss.
    const shortcutsChanged =
      before.shortcutToggle !== next.shortcutToggle ||
      before.shortcutPTT !== next.shortcutPTT ||
      before.shortcutInterpreter !== next.shortcutInterpreter ||
      before.pttEnabled !== next.pttEnabled;
    if (shortcutsChanged) {
      try { reRegisterShortcuts(); } catch (e) { console.warn('[ipc:set] reRegister failed', e); }
    }
    // Live-resize the pill window when the user moves the scale slider
    // in Settings. We only resize the COMPACT window because the
    // comfortable window doesn't read pillScale. The top-left anchor is
    // preserved (we re-pass the current x,y) so the user's drag position
    // survives the resize.
    if ((next as any).pillScale !== (before as any).pillScale) {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        const [w, h] = win.getSize();
        // The pill is the only window with width < 400 — cheap heuristic
        // that avoids needing to track densities per HWND here.
        if (w < 400) {
          try {
            // Uniform proportional model: this is the ONLY runtime resize
            // path (slider changes) — the pill never resizes on
            // hover/activity/states.
            const scale = Math.max(0.3, Math.min(1.5, (next as any).pillScale || 1));
            const newW = Math.round(176 * scale);
            const newH = Math.round(42 * scale);
            // Relax min/max BEFORE resize — they were locked at constructor
            // time to the prior dimensions and would otherwise refuse the
            // new format.
            win.setMinimumSize(newW, newH);
            win.setMaximumSize(newW, newH);
            const [x, y] = win.getPosition();
            win.setBounds({ x, y, width: newW, height: newH }, false);
            // Tell the renderer to re-stamp --pill-scale + data-window so
            // its zoom matches the new native bounds in the SAME frame.
            try { win.webContents.send('parlys:pillScaleChanged', scale); } catch { /* ignore */ }
          } catch (e) { console.warn('[ipc:set] pill resize failed', e); }
        }
      }
    }
    // Broadcast to every renderer (main + any secondary, e.g. future
    // panels) so their Zustand store sees the new value without having
    // to poll getSettings. Does NOT echo back to the sender — the
    // invoke()'s return value already carries the new state.
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      if (win.webContents === _e.sender) continue;
      try { win.webContents.send(IPC.ON_SETTINGS_CHANGED, next); } catch { /* ignore */ }
    }
    return next;
  });

  ipcMain.handle(IPC.GET_HISTORY, () => listHistory());
  ipcMain.handle(IPC.ADD_HISTORY, (_e, entry: unknown) => {
    const safe = validateHistoryEntry(entry);
    if (!safe) return { ok: false, error: 'invalid history entry' };
    return addHistory(safe as any);
  });
  ipcMain.handle(IPC.DELETE_HISTORY, (_e, id: unknown) => {
    const safe = validateHistoryId(id);
    if (!safe) return;
    return deleteHistory(safe);
  });
  ipcMain.handle(IPC.CLEAR_HISTORY, () => clearHistory());
  ipcMain.handle(IPC.TOGGLE_PIN_HISTORY, (_e, id: unknown) => {
    const safe = validateHistoryId(id);
    if (!safe) return false;
    return togglePinHistory(safe);
  });
  ipcMain.handle(IPC.GET_USAGE_STATS, () => getUsageStats());

  ipcMain.handle(IPC.EXPORT_HISTORY, async (event, rawFormat: unknown) => {
    const format = validateExportFormat(rawFormat);
    if (!format) return { ok: false, error: 'invalid format' };
    const { filename, content } = exportHistory(format);
    const win = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getAllWindows()[0];
    const res = await dialog.showSaveDialog(win!, {
      title: 'Exporter l\'historique',
      defaultPath: filename,
      filters: [
        format === 'json'     ? { name: 'JSON',     extensions: ['json'] } :
        format === 'markdown' ? { name: 'Markdown', extensions: ['md'] } :
        format === 'csv'      ? { name: 'CSV',      extensions: ['csv'] } :
                                { name: 'Texte',    extensions: ['txt'] },
      ],
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    try {
      await writeFile(res.filePath, content, 'utf-8');
      return { ok: true, path: res.filePath };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle(IPC.SET_AUTO_START, (_e, enabled: unknown) => {
    // Strict boolean: reject non-bool inputs entirely rather than
    // accepting any truthy value (was previously `!!enabled` which silently
    // accepted strings, numbers, etc.).
    if (typeof enabled !== 'boolean') return { ok: false, error: 'expected boolean' };
    const flag = enabled;
    try {
      app.setLoginItemSettings({
        openAtLogin: flag,
        // --hidden is read by main/index.ts to decide whether to hide the window on startup.
        args: flag ? ['--hidden'] : [],
      });
      setSettings({ autoStart: flag });
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle(IPC.COPY_TEXT, (_e, text: unknown) => {
    const safe = validateText(text);
    if (safe === null) return;
    copyToClipboard(safe);
  });
  ipcMain.handle(IPC.INJECT_TEXT, (_e, text: unknown) => {
    const safe = validateText(text);
    if (safe === null) return;
    return injectText(safe);
  });

  /**
   * The FULL dictation pipeline (Whisper → cleanup → replacements →
   * translation → LLM mode), with NO side effects — pure audio→text.
   * Shared verbatim by the classic path, the speculative path and (via the
   * parked PipelineResult) the commit. Throws on failure; callers map to an
   * error TranscribeResponse.
   */
  async function runTranscription(
    req: TranscribeRequest,
    t0: number,
    signal?: AbortSignal,
    settings: Settings = getSettings(),
  ): Promise<PipelineResult> {
    const tag = req.speculative ? `spec ${req.specId}` : 'classic';
    const buf = Buffer.from(req.audioBase64, 'base64');
    console.log(
      `[transcribe] received audio (${tag}): ${buf.length} bytes (${req.mimeType})` +
      (req.audioMs !== undefined ? ` audioMs=${req.audioMs}` : '') +
      (req.speechMs !== undefined ? ` speechMs=${req.speechMs}` : '') +
      (req.speech ? ` speechEnd=${req.speech.endMs}ms intervals=${req.speech.intervalsMs.length}` : ''),
    );
    // 1.2 KB ≈ a typical 100 ms opus frame + webm header — anything smaller
    // is almost certainly an empty container the user produced by mis-clicking
    // the record button. Was 500 B which was so low it accepted header-only
    // blobs and shipped them to Whisper, which returned hallucinated text.
    if (buf.length < 1200) {
      throw new Error('Audio trop court / silencieux. Parlez un peu plus longtemps.');
    }

    const t1 = Date.now();
    // Whisper bounds each upload separately so progressing long dictations
    // do not expire while later chunks are still queued.
    const r = await transcribeWithGroq(buf, req.mimeType,
      { ...settings, language: sourceLanguage(req.language, settings) }, signal, {
      speechMeta: req.speech,
      maxRetries: req.speculative ? 0 : undefined,
    });
    const t2 = Date.now();
    // NOTE: the `groq whisper:` prefix is parsed by scripts/_e2e-mic.js and
    // scripts/_bench-latency.js — keep it stable, tag goes at the end.
    console.log(`[transcribe] groq whisper: ${t2 - t1}ms → "${r.text.slice(0, 80)}" (lang=${r.language || '?'}) [${tag}]`);

    // Normalize whitespace without deleting lexical content. Acoustic
    // confidence filtering lives in Whisper; rewriting is a mode choice.
    const cleaned = cleanupTranscription(r.text, r.language || settings.language);
    if (cleaned !== r.text) {
      console.log(`[transcribe] cleanup: ${r.text.length}→${cleaned.length}ch (whitespace)`);
    }

    // Custom dictionary (replacements) — applied to the cleaned Whisper
    // output before anything else so translation / LLM see the corrected
    // text.
    let rawText = cleaned;
    if (settings.replacementsEnabled !== false && settings.replacements?.length) {
      const rs = Date.now();
      rawText = applyReplacements(rawText, settings.replacements);
      if (rawText !== cleaned) {
        console.log(`[transcribe] applied ${settings.replacements.length} replacement rule(s) in ${Date.now() - rs}ms`);
      }
    }

    // Automatic translation if target language requested (explicit in request
    // takes precedence over stored setting).
    const translateTo = (req.translateTo !== undefined ? req.translateTo : settings.translateTo) || '';
    let translated: string | null = null;
    let translateFailed = false;
    if (translateTo && rawText.trim()) {
      const ts = Date.now();
      const trAb = abortableSignal(LLM_TIMEOUT_MS, signal);
      try {
        translated = await translateText(rawText, translateTo, settings, r.language, () => { translateFailed = true; }, trAb.signal);
      } finally {
        trAb.dispose();
      }
      console.log(`[transcribe] translation → ${translateTo}: ${Date.now() - ts}ms${translateFailed ? ' (FAILED → source text)' : ''}`);
    }

    // LLM post-processing operates on whichever text we'll present
    // (translated if any, else raw) so the reformulation is in the
    // final target language. postProcess resolves the {{LANG}}
    // placeholder internally from (1) the explicit translation
    // target, (2) Whisper's detected language, or (3) the user's
    // language setting — in that order.
    let final = translated ?? rawText;
    let postProcessFailed = false;
    // Never post-process an EMPTY transcription: an LLM asked to
    // "reformulate" nothing tends to invent pleasantries out of thin air
    // ("Merci de votre attention"…) — the exact parasite-words bug this
    // pipeline is defending against.
    if (req.mode !== 'raw' && final.trim()) {
      const ps = Date.now();
      const langHint = (translateTo && !translateFailed ? translateTo : r.language) || sourceLanguage(req.language, settings);
      const ppAb = abortableSignal(LLM_TIMEOUT_MS, signal);
      try {
        final = await postProcess(final, req.mode, settings, langHint, () => { postProcessFailed = true; }, ppAb.signal);
      } finally {
        ppAb.dispose();
      }
      console.log(`[transcribe] llm post-process mode=${req.mode}: ${Date.now() - ps}ms${postProcessFailed ? ' (FAILED → raw text)' : ''}`);
    }
    // The mode/translation silently degraded to raw/source text — flag it
    // so the renderer can warn the user instead of presenting it as success.
    const empty = !final.trim();

    const durationMs = Date.now() - t0;
    const historyEntry: HistoryEntry = {
      id: randomUUID(),
      createdAt: Date.now(),
      rawText,
      finalText: final,
      mode: req.mode,
      language: r.language || req.language || 'auto',
      translatedTo: translateFailed ? undefined : translateTo || undefined,
      durationMs,
      audioMs: req.audioMs ?? 0,
      tags: [],
      wordCount: wordCount(final),
    };
    return {
      final,
      historyEntry,
      response: {
        ok: true,
        rawText,
        finalText: final,
        detectedLanguage: r.language,
        translatedTo: translateFailed ? undefined : translateTo || undefined,
        durationMs,
        postProcessFailed: postProcessFailed || undefined,
        translateFailed: translateFailed || undefined,
        empty: empty || undefined,
      },
    };
  }

  /**
   * Side effects of a finished dictation: clipboard, direct main-side
   * paste, deferred history write. Shared by the classic path and the
   * speculative commit so both behave byte-for-byte the same.
   * Returns whether the text was injected from main.
   */
  async function applyTranscriptionSideEffects(pr: PipelineResult): Promise<{
    injected: boolean; injectionFailed?: boolean;
  }> {
    const settings = getSettings();
    const final = pr.final;
    // A silent clip must neither erase the user's clipboard nor create an
    // empty history entry.
    if (!final.trim()) return { injected: false };

    // Automatic injection owns the clipboard inside its serialized queue.
    // Pre-copying here would let a second dictation overwrite the first
    // while it waits for hotkey release.
    if (settings.autoCopy && !settings.autoInject) {
      try { clipboard.writeText(sanitizeInjectionText(final)); } catch { /* clipboard busy */ }
    }

    // Inject DIRECTLY from main when autoInject is on, instead of returning
    // to the renderer and waiting for it to call back injectText(). This
    // removes a full renderer round-trip (IPC reply → React processing →
    // IPC call) from the paste path — the Ctrl+V fires the instant Whisper
    // + cleanup finish here. The renderer skips its own injectText when it
    // sees `injected: true`, so there's no double paste.
    let injected = false;
    let injectionFailed = false;
    if (settings.autoInject && final.trim()) {
      try { await injectText(final); injected = true; }
      catch (e) {
        injectionFailed = true;
        console.warn('[transcribe] injection failed; preserve text without automatic retry:', e);
      }
    }

    // Persist after injection and before acknowledging success. Otherwise
    // the renderer can refresh history before the deferred write, and quit
    // immediately after a successful dictation can lose that entry.
    if (pr.historyEntry) {
      const entry = pr.historyEntry;
      try { addHistory(entry); }
      catch (e) { console.warn('[transcribe] addHistory failed:', e); }
    }
    return { injected, injectionFailed: injectionFailed || undefined };
  }

  ipcMain.handle(IPC.TRANSCRIBE, async (_e, rawReq: unknown): Promise<TranscribeResponse> => {
    const req = validateTranscribeRequest(rawReq);
    if (!req) {
      return { ok: false, rawText: '', finalText: '', durationMs: 0, error: 'invalid request' };
    }
    const t0 = Date.now();
    const settings = getSettings();
    // Self-prewarm (belt-and-suspenders): warm the Whisper origin AND the
    // configured post-process LLM origin in case the renderer's record-start
    // PREWARM was dropped. Fire-and-forget; the pooled socket is reused by
    // the Whisper POST + post-process below.
    prewarmGroq(settings.groqApiKey || '');
    if (req.mode !== 'raw') prewarmLlm(settings);

    // --- SPECULATIVE: run the pipeline sans side effects, park the result.
    if (req.speculative && req.specId) {
      purgeExpiredSpecs();
      // One dictation at a time: any older parked speculation is dead
      // weight (stop() only ever commits the NEWEST spec id) — abort it so
      // an obsolete Whisper call stops burning bandwidth/rate-limit.
      abortSpecEntries('superseded by newer speculation');
      const abort = new AbortController();
      const promise = runTranscription(req, t0, abort.signal, settings).catch((err: any): PipelineResult => ({
        final: '',
        historyEntry: null,
        response: {
          ok: false, rawText: '', finalText: '',
          durationMs: Date.now() - t0, error: err?.message || String(err),
        },
      }));
      specRegistry.set(req.specId, {
        promise, abort, createdAt: Date.now(), ownerId: _e.sender.id,
        settingsKey: transcriptionSettingsKey(settings), committing: false,
      });
      const pr = await promise;
      console.log(`[latency] spec ${req.specId} pipeline=${Date.now() - t0}ms ok=${pr.response.ok}`);
      return pr.response;
    }

    // --- CLASSIC: any parked speculation is now obsolete by definition.
    abortSpecEntries('superseded by classic transcription');
    try {
      const pr = await runTranscription(req, t0);
      const delivery = await applyTranscriptionSideEffects(pr);
      console.log(`[latency] classic total=${Date.now() - t0}ms injected=${delivery.injected}`);
      return { ...pr.response, ...delivery, durationMs: Date.now() - t0 };
    } catch (err: any) {
      console.error('[transcribe] error:', err?.message || err);
      return {
        ok: false,
        rawText: '',
        finalText: '',
        durationMs: Date.now() - t0,
        error: err?.message || String(err),
      };
    }
  });

  // Commit a parked speculative transcription: await it (usually already
  // resolved), apply the side effects NOW, return the full response. On any
  // miss (unknown id, expired, pipeline failed) → specMiss: the renderer
  // falls back to a classic transcription of the final clip it still holds,
  // i.e. exactly today's behaviour.
  ipcMain.handle(IPC.TRANSCRIBE_COMMIT, async (_e, rawReq: unknown): Promise<TranscribeResponse> => {
    const req = validateTranscribeCommitRequest(rawReq);
    const t0 = Date.now();
    const miss = (why: string): TranscribeResponse => ({
      ok: false, rawText: '', finalText: '', durationMs: Date.now() - t0,
      specMiss: true, error: why,
    });
    if (!req) return miss('invalid request');
    purgeExpiredSpecs();
    const entry = specRegistry.get(req.specId);
    if (!entry || entry.ownerId !== _e.sender.id || entry.committing) {
      console.warn(`[latency] spec-commit MISS ${req.specId} (not in registry)`);
      return miss('speculation introuvable');
    }
    entry.committing = true;
    const pr = await entry.promise;
    const waitedMs = Date.now() - t0;
    // Keep the entry registered while awaiting it so superseding work can
    // still cancel it. Never commit a result made with stale preferences.
    if (specRegistry.get(req.specId) !== entry || entry.abort.signal.aborted) {
      return miss('speculation annulée');
    }
    specRegistry.delete(req.specId);
    if (entry.settingsKey !== transcriptionSettingsKey(getSettings())
      || Date.now() - entry.createdAt > SPEC_TTL_MS) {
      return miss('paramètres modifiés ou speculation expirée');
    }
    if (!pr.response.ok) {
      console.warn(`[latency] spec-commit ${req.specId} pipeline had FAILED (${pr.response.error}) → renderer falls back`);
      return { ...pr.response, specMiss: true };
    }
    const delivery = await applyTranscriptionSideEffects(pr);
    console.log(
      `[latency] spec-commit ${req.specId} waited=${waitedMs}ms total=${Date.now() - t0}ms ` +
      `injected=${delivery.injected} → "${pr.final.slice(0, 60)}"`,
    );
    return { ...pr.response, ...delivery, durationMs: Date.now() - t0 };
  });

  // -------------------------------------------------------------------
  // INTERPRETER — voice-to-voice translation pipeline.
  //
  //   Audio in (Whisper) → translated text (Groq llama) → streamed
  //   MP3 chunks pushed to the renderer via IPC.ON_INTERPRET_CHUNK.
  //
  // The handler returns the final metadata (rawText, translatedText,
  // ttfbMs) synchronously once the last chunk has been emitted, so the
  // renderer can show latency stats next to the classic transcribe
  // ones. Chunks are streamed as soon as they arrive from the TTS
  // provider — playback begins ~300-800 ms after end-of-audio on a
  // cold path.
  // -------------------------------------------------------------------
  ipcMain.handle(IPC.INTERPRET, async (event, rawReq: unknown): Promise<InterpretResponse> => {
    const req = validateInterpretRequest(rawReq);
    if (!req) {
      return {
        ok: false, requestId: '', rawText: '', translatedText: '',
        durationMs: 0, error: 'invalid request',
      };
    }
    const sender = event.sender;
    const send = (payload: InterpretChunkEvent) => {
      if (!sender.isDestroyed()) {
        sender.send(IPC.ON_INTERPRET_CHUNK, payload);
      }
    };

    const t0 = Date.now();
    let continuousQueue: ContinuousInterpretQueue | undefined;
    let releaseContinuous: (() => void) | undefined;
    if (req.continuous) {
      const queue = continuousInterpretQueues.get(sender.id)
        || { tail: Promise.resolve(), pending: 0, bytes: 0 };
      // Protect memory when speech arrives faster than the provider processes
      // it. Rejection is visible and closes the matching player; never silently
      // discard an older, already accepted phrase to make room for a new one.
      if (queue.pending >= MAX_CONTINUOUS_PHRASES
        || queue.bytes + req.audioBase64.length > MAX_CONTINUOUS_QUEUED_BYTES) {
        const error = 'La traduction a pris du retard. Attendez la fin des phrases en cours.';
        send({ requestId: req.requestId, seq: 0, chunkBase64: '', mime: 'audio/mpeg', done: true, error });
        return { ok: false, requestId: req.requestId, rawText: '', translatedText: '', durationMs: 0, error };
      }
      continuousQueue = queue;
      const preceding = queue.tail;
      queue.tail = new Promise<void>((resolve) => { releaseContinuous = resolve; });
      queue.pending++;
      queue.bytes += req.audioBase64.length;
      continuousInterpretQueues.set(sender.id, queue);
      await preceding;
    } else {
      // Explicit one-shot requests retain replacement semantics. Continuous
      // phrases own separate controllers and must never cancel one another.
      currentInterpretAbort?.abort('superseded');
    }
    const reqAbort = new AbortController();
    if (!req.continuous) currentInterpretAbort = reqAbort;

    let seq = 0;
    let ttfbMs: number | undefined;
    let ttsQueue: Promise<void> = Promise.resolve();
    try {
      if (sender.isDestroyed()) throw new Error('Fenêtre de traduction fermée.');
      const settings = getSettings();
      const buf = Buffer.from(req.audioBase64, 'base64');
      console.log(`[interpret] received audio: ${buf.length} bytes (${req.mimeType}) → ${req.targetLang}`);
      if (buf.length < 1200) {
        throw new Error('Audio trop court / silencieux. Parlez un peu plus longtemps.');
      }

      // Fire-and-forget TLS warm-up for every origin we're about to
      // hit. Each of these 2 calls opens a TLS session that undici's
      // global agent keeps pooled for ~60 s. When we then POST to the
      // real endpoints, no TCP + TLS handshake → ~40-100 ms saved per
      // host, compounded over Whisper + translate + TTS.
      prewarmGroq(settings.groqApiKey || '');
      // The interpreter's translate step runs on translateBackend() — which
      // is Cerebras when that provider is selected. Warm it too.
      prewarmLlm(settings);
      if (settings.ttsProvider === 'cartesia') {
        prewarmCartesia(settings.ttsApiKey?.cartesia || '');
      }

      // 1) Whisper transcription in the SOURCE language.
      //
      const t1 = Date.now();
      const hintLang = sourceLanguage(req.sourceLang, settings);
      const whisperSettings = { ...settings, language: hintLang };
      const sttAb = abortableSignal(STT_TIMEOUT_MS, reqAbort.signal);
      let r: Awaited<ReturnType<typeof transcribeWithGroq>>;
      try {
        r = await transcribeWithGroq(buf, req.mimeType, whisperSettings, sttAb.signal);
      } finally {
        sttAb.dispose();
      }
      reqAbort.signal.throwIfAborted();
      console.log(`[interpret] whisper: ${Date.now() - t1}ms → "${r.text.slice(0, 80)}" (lang=${r.language || '?'}, hint=${hintLang || 'auto'})`);

      // Preserve source words before translation, including valid closings.
      const cleaned = cleanupTranscription(r.text, r.language || hintLang);
      let rawText = cleaned;
      if (settings.replacementsEnabled !== false && settings.replacements?.length) {
        rawText = applyReplacements(rawText, settings.replacements);
      }

      if (!rawText.trim()) {
        throw new Error('Aucune parole détectée dans l\'audio.');
      }

      // 2) + 3) Streaming translate *overlapped* with streaming TTS.
      //
      // The naive pipeline runs translate to completion (~150-400 ms),
      // then starts TTS (another ~150-250 ms before the first MP3
      // byte). Here we kick off two smaller TTS calls back-to-back:
      // the first one starts the moment the translator emits a full
      // sentence (end mark `.!?` or end-of-stream), the second covers
      // whatever arrives afterwards. For short utterances (one
      // sentence, the common case) the second branch is a no-op.
      //
      // Net win: the user starts hearing the translation ~100-250 ms
      // earlier, because the TTS handshake (TCP + TLS + server warm-up)
      // overlaps with the final tokens of the translator instead of
      // happening after them.
      const t2 = Date.now();
      // Each sentence-sized TTS call gets its OWN deadline (so a long first
      // sentence can't starve the tail) chained to reqAbort.signal (so a
      // supersede cancels the in-flight stream). dispose() in finally always
      // clears the timer. An aborted TTS fetch throws → caught by the handler's
      // outer catch, which emits the (clean or error) done sentinel.
      const dispatchTTS = async (partial: string): Promise<void> => {
        reqAbort.signal.throwIfAborted();
        const ttsAb = abortableSignal(TTS_TIMEOUT_MS, reqAbort.signal);
        try {
          for await (const { chunk, mime } of streamTTS(settings, partial, { language: req.targetLang, signal: ttsAb.signal })) {
            reqAbort.signal.throwIfAborted();
            if (ttfbMs === undefined) {
              ttfbMs = Date.now() - t2;
              console.log(`[interpret] first audio chunk after ${ttfbMs}ms from translate start`);
            }
            send({
              requestId: req.requestId,
              seq: seq++,
              chunkBase64: chunk.toString('base64'),
              mime,
              done: false,
            });
          }
        } finally {
          ttsAb.dispose();
        }
      };

      let translatedFull = '';
      let pending = '';
      // Queue of in-flight TTS tasks so we can await them IN ORDER
      // before emitting the final done-sentinel. We never kick off
      // more than one TTS at a time — sequential playback is the
      // desired UX (otherwise the user hears two voices overlap).
      // First error from any ordered TTS task. Each enqueue attaches a
      // .catch so a rejected dispatch can never become an ORPHANED unhandled
      // rejection when the translate loop throws first (e.g. on supersede) and
      // the drain below is skipped. The captured error is re-thrown after the
      // drain so a genuine TTS failure still reaches the catch (→ error sentinel).
      let ttsError: unknown = null;
      const enqueueTTS = (text: string) => {
        ttsQueue = ttsQueue.then(() => dispatchTTS(text)).catch((e) => { if (ttsError === null) ttsError = e; });
      };
      let firstSentenceSent = false;

      // Global master switch — when OFF, we skip every TTS call (saves
      // API credits) and the renderer will only show the translated
      // text. The translate stream still runs because the user WANTS
      // the text.
      const speakOn = settings.speakTranslations !== false;

      // Deadline for the whole translate stream, chained to reqAbort so a
      // supersede tears it down. dispose() after the loop in all paths.
      const trAb = abortableSignal(LLM_TIMEOUT_MS, reqAbort.signal);
      try {
        for await (const delta of streamTranslate(rawText, req.targetLang, settings, r.language, trAb.signal)) {
          reqAbort.signal.throwIfAborted();
          translatedFull += delta;
          pending += delta;
          if (!speakOn) continue;
          // Scan the pending buffer for a natural sentence boundary.
          // We look for the LAST terminal mark so a single multi-sentence
          // delta gets split into two TTS calls if the model emits it in
          // one shot (rare but possible on 8B).
          const match = pending.match(/^([\s\S]*[.!?…])(\s+|$)/);
          if (match && !firstSentenceSent) {
            const firstChunk = match[1].trim();
            pending = pending.slice(match[0].length);
            if (firstChunk.length >= 2) {
              firstSentenceSent = true;
              const toSpeak = firstChunk;
              enqueueTTS(toSpeak);
            }
          }
        }
      } finally {
        trAb.dispose();
      }
      console.log(`[interpret] translate stream done in ${Date.now() - t2}ms → "${translatedFull.slice(0, 80)}"${speakOn ? '' : ' (TTS disabled)'}`);

      if (speakOn) {
        // Whatever is left in `pending` after the stream closes is the
        // tail (if we split) or the full translation (if we never hit a
        // sentence mark — one-word inputs, abbreviations, etc.).
        const tail = pending.trim();
        if (tail.length > 0) {
          enqueueTTS(tail);
        }
      }
      // If the stream produced nothing useful, fall back to the one-shot
      // translate so the user still gets the text (and audio if enabled).
      // Should be rare.
      if (!translatedFull.trim()) {
        console.warn('[interpret] translate stream produced empty output, falling back to one-shot');
        const fbAb = abortableSignal(LLM_TIMEOUT_MS, reqAbort.signal);
        let oneShot: string;
        try {
          oneShot = await translateText(rawText, req.targetLang, settings, r.language, undefined, fbAb.signal);
        } finally {
          fbAb.dispose();
        }
        if (oneShot.trim()) {
          translatedFull = oneShot;
          if (speakOn) {
            enqueueTTS(oneShot);
          }
        }
      }

      // Drain every TTS call we kicked off before signalling completion.
      await ttsQueue;
      reqAbort.signal.throwIfAborted();
      // Re-throw a TTS failure captured on the ordered chain so it reaches
      // the catch below (→ error sentinel) instead of being silently dropped.
      if (ttsError) throw ttsError;

      const translated = translatedFull.trim();

      // Flush sentinel so the renderer can close its MediaSource buffer.
      // Always sent, even when TTS is off, so the renderer's queue
      // state-machine resolves cleanly instead of waiting forever.
      send({ requestId: req.requestId, seq: seq++, chunkBase64: '', mime: 'audio/mpeg', done: true });

      const durationMs = Date.now() - t0;
      console.log(`[interpret] done: total=${durationMs}ms, ttfb=${ttfbMs}ms, chunks=${seq}`);

      addHistory({
        id: randomUUID(),
        createdAt: Date.now(),
        rawText,
        finalText: translated,
        mode: 'raw',
        language: r.language || req.sourceLang || 'auto',
        translatedTo: req.targetLang,
        durationMs,
        audioMs: 0,
        tags: ['interpret'],
        wordCount: wordCount(translated),
      });

      return {
        ok: true,
        requestId: req.requestId,
        rawText,
        translatedText: translated,
        detectedLanguage: r.language,
        durationMs,
        ttfbMs,
      };
    } catch (err: any) {
      // DISTINGUISH the abort cause via OUR request controller (more reliable
      // than sniffing the thrown error, whose shape varies by runtime):
      //   - superseded → a NEWER interpret replaced this one. Emit a CLEAN
      //     done sentinel (NO error) for THIS requestId so the renderer just
      //     finishes the old phrase quietly. Sentinels are keyed by requestId,
      //     so this never disturbs the new request's player.
      //   - timeout / any other error → emit done WITH an error so the UI warns.
      const superseded = reqAbort.signal.aborted && isSupersededReason(reqAbort.signal.reason);
      // A translation failure may happen while its first TTS sentence is
      // still running. Stop and drain it before emitting done / releasing the
      // continuous queue, so late chunks cannot follow the terminal sentinel.
      if (!reqAbort.signal.aborted) reqAbort.abort(err);
      await ttsQueue;
      if (superseded) {
        console.warn('[interpret] superseded by a newer request — finishing old phrase quietly');
        send({ requestId: req.requestId, seq: seq++, chunkBase64: '', mime: 'audio/mpeg', done: true });
        return {
          ok: false,
          requestId: req.requestId,
          rawText: '',
          translatedText: '',
          durationMs: Date.now() - t0,
          error: 'superseded',
        };
      }
      const msg = err?.message || String(err);
      console.error('[interpret] error:', msg);
      // Tell the renderer to tear down its player.
      send({
        requestId: req.requestId,
        seq: seq++,
        chunkBase64: '',
        mime: 'audio/mpeg',
        done: true,
        error: msg,
      });
      return {
        ok: false,
        requestId: req.requestId,
        rawText: '',
        translatedText: '',
        durationMs: Date.now() - t0,
        error: msg,
      };
    } finally {
      // Clear our module slot iff still the current owner — a newer request
      // may have already replaced (and superseded) us, in which case it owns
      // the slot now and must not be cleared.
      if (currentInterpretAbort === reqAbort) currentInterpretAbort = null;
      if (continuousQueue) {
        continuousQueue.pending--;
        continuousQueue.bytes -= req.audioBase64.length;
        releaseContinuous?.();
        if (continuousQueue.pending === 0 && continuousInterpretQueues.get(sender.id) === continuousQueue) {
          continuousInterpretQueues.delete(sender.id);
        }
      }
    }
  });

  // -------------------------------------------------------------------
  // PREWARM — fire-and-forget TLS session opener. Called by the
  // renderer the moment the user starts recording so all HTTPS pipes
  // (Groq + TTS provider) are hot by the time the audio upload begins.
  // The payload is irrelevant — only the TCP + TLS handshake matters.
  // Saves 40-80 ms on EACH of Whisper, translate and TTS when the
  // socket is still in undici's pool.
  // -------------------------------------------------------------------
  ipcMain.on(IPC.PREWARM, () => {
    const settings = getSettings();
    prewarmGroq(settings.groqApiKey || '');
    // Warm the configured post-process LLM origin too (often Cerebras — a
    // different origin than Groq), so the dictation post-process doesn't pay
    // a cold TLS handshake on the paste path.
    prewarmLlm(settings);
    if (settings.ttsProvider === 'cartesia') {
      prewarmCartesia(settings.ttsApiKey?.cartesia || '');
    }
  });

  // -------------------------------------------------------------------
  // LIST_VOICES — fetch the live voice catalog from a TTS provider so
  // the Settings UI can render a filterable picker with every available
  // voice (~100 from Cartesia, 30+ premade ElevenLabs, 11 OpenAI).
  //
  // The renderer caches the list client-side for 1h per provider, so
  // this handler is called rarely (on Settings mount + manual refresh).
  // -------------------------------------------------------------------
  ipcMain.handle(IPC.LIST_VOICES, async (_e, providerRaw: unknown): Promise<VoiceInfo[]> => {
    const provider = (typeof providerRaw === 'string' ? providerRaw : '') as TTSProvider;
    if (!['cartesia', 'elevenlabs', 'openai'].includes(provider)) {
      return [];
    }
    const settings = getSettings();
    const apiKey = settings.ttsApiKey?.[provider] || '';
    try {
      const list = await listVoices(provider, apiKey);
      console.log(`[voices] ${provider}: ${list.length} voices`);
      return list;
    } catch (err: any) {
      console.error(`[voices] ${provider} error:`, err?.message || err);
      return [];
    }
  });

  // -------------------------------------------------------------------
  // SPEAK — simple text-to-speech bypassing Whisper. Streams MP3 chunks
  // on the same IPC.ON_INTERPRET_CHUNK channel so the renderer can
  // reuse the existing InterpretPlayer. Used by the Listener's audio
  // mode (the text is already in the target language so we just need
  // voice synthesis).
  // -------------------------------------------------------------------
  ipcMain.handle(IPC.SPEAK, async (event, rawReq: unknown): Promise<{ ok: boolean; ttfbMs?: number; error?: string; requestId: string }> => {
    const req = validateSpeakRequest(rawReq);
    if (!req) {
      return { ok: false, requestId: '', error: 'invalid request' };
    }
    const sender = event.sender;
    const send = (payload: InterpretChunkEvent) => {
      if (!sender.isDestroyed()) sender.send(IPC.ON_INTERPRET_CHUNK, payload);
    };

    // ABORT-PREVIOUS (#6): a new speak supersedes any still-streaming one so we
    // don't pay for / hear two overlapping TTS streams. The prior controller is
    // aborted with reason 'superseded'; its handler emits a CLEAN done sentinel.
    currentSpeakAbort?.abort('superseded');
    const reqAbort = new AbortController();
    currentSpeakAbort = reqAbort;

    let seq = 0;
    let ttfbMs: number | undefined;
    try {
      const settings = getSettings();
      // Master mute — skip TTS entirely, but still fire the done
      // sentinel so the renderer's MediaSource queue resolves instead
      // of stalling (InterpretPlayer would otherwise leak buffers).
      if (settings.speakTranslations === false) {
        send({ requestId: req.requestId, seq: seq++, chunkBase64: '', mime: 'audio/mpeg', done: true });
        return { ok: true, requestId: req.requestId };
      }
      const t0 = Date.now();
      // Per-call TTS deadline chained to reqAbort (so a supersede cancels the
      // in-flight stream). dispose() in finally clears the timer.
      const ttsAb = abortableSignal(TTS_TIMEOUT_MS, reqAbort.signal);
      try {
        const iter = streamTTS(settings, req.text, { language: req.language, signal: ttsAb.signal });
        for await (const { chunk, mime } of iter) {
          if (ttfbMs === undefined) ttfbMs = Date.now() - t0;
          send({
            requestId: req.requestId,
            seq: seq++,
            chunkBase64: chunk.toString('base64'),
            mime,
            done: false,
          });
        }
      } finally {
        ttsAb.dispose();
      }
      send({ requestId: req.requestId, seq: seq++, chunkBase64: '', mime: 'audio/mpeg', done: true });
      return { ok: true, ttfbMs, requestId: req.requestId };
    } catch (err: any) {
      // Superseded → CLEAN done sentinel (no error) for THIS requestId so the
      // renderer finishes the old phrase quietly. Otherwise (timeout / failure)
      // emit done WITH an error so the UI warns. See INTERPRET for the rationale.
      const superseded = reqAbort.signal.aborted && isSupersededReason(reqAbort.signal.reason);
      if (superseded) {
        console.warn('[speak] superseded by a newer request — finishing old phrase quietly');
        send({ requestId: req.requestId, seq: seq++, chunkBase64: '', mime: 'audio/mpeg', done: true });
        return { ok: false, error: 'superseded', requestId: req.requestId };
      }
      const msg = err?.message || String(err);
      console.error('[speak] error:', msg);
      send({ requestId: req.requestId, seq: seq++, chunkBase64: '', mime: 'audio/mpeg', done: true, error: msg });
      return { ok: false, error: msg, requestId: req.requestId };
    } finally {
      // Clear our slot iff still the current owner (a newer request may already own it).
      if (currentSpeakAbort === reqAbort) currentSpeakAbort = null;
    }
  });

  // -------------------------------------------------------------------
  // LISTENER_TRANSCRIBE — one-shot audio segment → transcription +
  // optional translation. Called by the listener hook once per VAD
  // segment. Returns *both* the source transcription and the translated
  // text so the UI can render side-by-side. If listenerMode='audio',
  // the renderer itself kicks off a TTS playback via IPC.INTERPRET —
  // no new pipeline needed here, just the text response.
  // -------------------------------------------------------------------
  ipcMain.handle(IPC.LISTENER_TRANSCRIBE, async (_e, rawReq: unknown): Promise<{
    ok: boolean;
    text: string;
    translated?: string;
    sourceLang?: string;
    error?: string;
    translateFailed?: boolean;
  }> => {
    try {
      const req = validateListenerTranscribeRequest(rawReq);
      if (!req) {
        return { ok: false, text: '', error: 'invalid request' };
      }
      const settings = getSettings();
      const buf = Buffer.from(req.audioBase64, 'base64');
      if (buf.length < 1200) {
        return { ok: false, text: '', error: 'audio too short' };
      }
      const listenerHint = sourceLanguage(req.sourceLang, settings);
      const whisperSettings = { ...settings, language: listenerHint };
      const sttAb = abortableSignal(STT_TIMEOUT_MS);
      let wh: Awaited<ReturnType<typeof transcribeWithGroq>>;
      try {
        wh = await transcribeWithGroq(buf, req.mimeType, whisperSettings, sttAb.signal);
      } finally {
        sttAb.dispose();
      }
      // Same lexical preservation as the dictation/interpret pipelines.
      const cleaned = cleanupTranscription(wh.text, wh.language || listenerHint);
      // Match the transcribe/interpret pipelines' truthiness exactly
      // (`!== false` applies when the flag is true OR undefined) so the
      // listener never silently skips the user's dictionary on a settings
      // object where the field is absent.
      const text = (settings.replacementsEnabled !== false && settings.replacements?.length)
        ? applyReplacements(cleaned, settings.replacements)
        : cleaned;
      if (!text.trim()) {
        return { ok: true, text: '', sourceLang: wh.language };
      }
      let translated: string | undefined;
      let translateFailed = false;
      const tgt = req.targetLang;
      // Only translate if target differs from detected source. translateText
      // never throws (it catches internally + falls back to source text), so
      // no try/catch is needed — we use its onFail callback to flag a silent
      // degradation so the contract matches the dictation pipeline.
      if (tgt && tgt !== (wh.language || listenerHint)) {
        const trAb = abortableSignal(LLM_TIMEOUT_MS);
        try {
          translated = await translateText(text, tgt, settings, wh.language, () => { translateFailed = true; }, trAb.signal);
        } finally {
          trAb.dispose();
        }
        if (translateFailed) console.warn('[listener] translate degraded to source text');
      }
      return { ok: true, text, translated, sourceLang: wh.language, translateFailed: translateFailed || undefined };
    } catch (err: any) {
      console.error('[listener] error:', err?.message || err);
      return { ok: false, text: '', error: err?.message || String(err) };
    }
  });

  // -------------------------------------------------------------------
  // Auto-updater handlers. All three are fire-and-forget from the
  // renderer's perspective — the actual state machine lives in
  // src/main/updater.ts and pushes transitions via ON_UPDATER_STATE.
  // -------------------------------------------------------------------
  ipcMain.handle(IPC.UPDATER_CHECK, async () => {
    await checkForUpdates();
  });
  ipcMain.handle(IPC.UPDATER_INSTALL, () => {
    // Fires app.quit() → app.relaunch() internally. No return value
    // meaningful; by the time the renderer would read it, we're gone.
    installAndRestart();
  });
  ipcMain.handle(IPC.UPDATER_GET_STATE, () => {
    return getUpdaterState();
  });
}
