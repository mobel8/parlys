import { app, clipboard, BrowserWindow } from 'electron';
import { exec, execFile } from 'child_process';
import { platform } from 'os';
import { appendFileSync } from 'fs';
import { join } from 'path';
import { getLastExternalHwnd } from './focus';
import { getWin32, pointerToHwnd, VK } from './win32';
import { sanitizeInjectionText } from './validate';
import { getSettings } from './config';

// Opt-in trace log for the paste pipeline. Off by default. Set
// PARLYS_DEBUG_INJECT=1 in the environment to dump one line per inject
// call to %APPDATA%\parlys\inject-debug.log — useful when a user
// reports "ne colle pas dans X" so we can confirm exactly which HWND
// was targeted, which was foreground at keystroke time, and whether
// keybd_event was reached. Electron stdout isn't reliably flushed to
// the redirected runtime.log on Windows, hence the file fallback.
const DEBUG_INJECT = process.env.PARLYS_DEBUG_INJECT === '1';
function diagLog(...parts: unknown[]): void {
  if (!DEBUG_INJECT) return;
  try {
    const line = `[${new Date().toISOString()}] [inject] ${parts.map(String).join(' ')}\n`;
    appendFileSync(join(app.getPath('userData'), 'inject-debug.log'), line);
  } catch { /* best-effort */ }
}

/**
 * Modifier keys that MUST be physically released before we inject
 * anything. The user's dictation hotkey is a modifier combo
 * (Ctrl+Shift+Space by default) and with speculative STT the paste fires
 * ~25 ms after the keypress — while Ctrl and Shift are still physically
 * held. The OS then combines the held modifiers with our injected keys:
 *   - paste mode: Ctrl+V becomes Ctrl+Shift+V (paste-special, clipboard
 *     history, terminal menus…)
 *   - type mode: EVERY typed character becomes Ctrl+Shift+<char> — a
 *     burst of app shortcuts that "navigates elsewhere several times"
 *     instead of inserting text.
 * Generic VK_SHIFT/VK_CONTROL/VK_MENU cover both left and right variants;
 * Win keys only exist as L/R.
 */
const MODIFIER_VKS: number[] = [VK.SHIFT, VK.CONTROL, VK.MENU, VK.LWIN, VK.RWIN];

/** How long we're willing to wait for the user to lift the hotkey keys.
 *  Human release-after-press is typically 50-150 ms; 800 ms only triggers
 *  if the user deliberately keeps the combo held. */
const MODIFIER_RELEASE_TIMEOUT_MS = 800;
const MODIFIER_POLL_MS = 5;

/** VKs currently reported down by GetAsyncKeyState (high bit set). */
function heldModifiers(w: any): number[] {
  const held: number[] = [];
  for (const vk of MODIFIER_VKS) {
    try {
      if ((w.GetAsyncKeyState(vk) & 0x8000) !== 0) held.push(vk);
    } catch { throw new Error('Impossible de vérifier les touches du raccourci.'); }
  }
  return held;
}

/**
 * Block until no modifier key is physically held, so injected keystrokes
 * reach the target as plain text — never as shortcut combos.
 *
 * Strategy: poll every 5 ms (near-zero cost, near-zero added latency once
 * the user's fingers lift — the common case is 0 iterations because the
 * user already released, or ~10-20 iterations ≈ 50-100 ms while the finger
 * comes up). If the user keeps holding the combo past the timeout, leave
 * the text in the clipboard and report a failed insertion.
 */
async function waitModifiersReleased(w: any): Promise<void> {
  if (!w?.GetAsyncKeyState) throw new Error('Impossible de vérifier les touches du raccourci.');
  const start = Date.now();
  let held = heldModifiers(w);
  if (held.length === 0) return;
  diagLog(`modifiers held at inject time: [${held.map((v) => '0x' + v.toString(16)).join(',')}] — waiting for release`);
  while (held.length > 0 && Date.now() - start < MODIFIER_RELEASE_TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, MODIFIER_POLL_MS));
    held = heldModifiers(w);
  }
  if (held.length > 0) {
    throw new Error('Insertion annulée : les touches du raccourci sont encore enfoncées. Le texte reste dans le presse-papiers.');
  } else {
    diagLog(`modifiers released after ${Date.now() - start} ms`);
  }
}

export function copyToClipboard(text: string): void {
  clipboard.writeText(sanitizeInjectionText(text));
}

/**
 * Inject text into the target app:
 *   1. Copy text to clipboard.
 *   2. Blur our window(s) so Windows-level focus releases us.
 *   3. On Windows: call `SetForegroundWindow(targetHwnd)` + `keybd_event(Ctrl+V)`
 *      directly via koffi. No child process, no console flash.
 *   4. Fallback to PowerShell only if koffi is unavailable.
 *   5. macOS/Linux: osascript / xdotool.
 *
 * We do NOT restore the previous clipboard: users expect the transcription
 * to remain available for re-pasting.
 */
let injectionTail: Promise<void> = Promise.resolve();

export function injectText(text: string): Promise<void> {
  const safe = sanitizeInjectionText(text);
  const target = platform() === 'win32' ? getLastExternalHwnd() : null;
  const task = injectionTail.then(() => performInjection(safe, target));
  injectionTail = task.catch(() => {});
  return task;
}

async function performInjection(text: string, targetHwnd: string | null): Promise<void> {
  // Strip C0 control chars + Unicode bidi-override marks (Trojan Source)
  // before the clipboard write. Defense-in-depth against LLM hallucinations
  // or replacements rules that would inject hidden control bytes — these
  // are interpreted as commands when pasted into a terminal or messaging
  // app. Keep tab/LF/CR (legitimate whitespace).
  const safe = sanitizeInjectionText(text);
  clipboard.writeText(safe);
  if (!safe) return;
  diagLog(`called len=${safe.length} preview="${safe.slice(0, 40)}"`);

  // Blur our windows so focus can move to the target app.
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.blur(); } catch {}
  }

  const os = platform();
  if (os === 'win32') {
    if (!targetHwnd || !/^\d+$/.test(targetHwnd) || BigInt(targetHwnd) <= 0n) {
      throw new Error('Insertion annulée : aucune fenêtre cible identifiée. Le texte reste dans le presse-papiers.');
    }
    // Per-user injection mode. `paste` (Ctrl+V) is fast and the historical
    // default; `type` writes each character via SendInput KEYEVENTF_UNICODE
    // and is the ONLY thing that works inside terminal TUI apps (Claude
    // Code, vim, tmux, REPLs) that consume keystrokes in raw mode and
    // never translate Ctrl+V to a clipboard paste.
    const settings = getSettings();
    const mode = (settings as any).injectMode === 'type' ? 'type' : 'paste';
    diagLog(`win32 mode=${mode} targetHwnd=${targetHwnd}`);
    if (mode === 'type') {
      const ok = await sendTextNative(safe, targetHwnd);
      diagLog(`sendTextNative returned ${ok}`);
      if (!ok) {
        // If SendInput Unicode is unavailable (no koffi, etc.) fall back to
        // paste so at least the clipboard is populated for manual Ctrl+V.
        if (!(await sendPasteNative(targetHwnd))) await sendPastePowerShell(targetHwnd);
      }
    } else {
      const ok = await sendPasteNative(targetHwnd);
      diagLog(`sendPasteNative returned ${ok}`);
      if (!ok) {
        console.warn('[inject] native path unavailable, using PowerShell fallback');
        await sendPastePowerShell(targetHwnd);
      }
    }
  } else if (os === 'darwin') {
    await new Promise((r) => setTimeout(r, 80));
    await new Promise<void>((resolve, reject) => {
      exec(`osascript -e 'tell application "System Events" to keystroke "v" using command down'`, (err) => {
        if (err) { reject(err); return; }
        resolve();
      });
    });
  } else {
    // Linux: Wayland uses different injection tools than X11.
    // xdotool only works on X11 — on Wayland it fails silently because
    // the compositor isolates apps from synthetic input. Detect via
    // WAYLAND_DISPLAY and try wtype (simple) then ydotool (needs daemon).
    const isWayland = !!process.env.WAYLAND_DISPLAY;
    await new Promise((r) => setTimeout(r, 80));
    if (isWayland) {
      const tryWtype = await execAndCheck('wtype -M ctrl v -m ctrl');
      if (!tryWtype) {
        // ydotool key codes: 29=LeftCtrl, 47=V. Format: code:state (1=down, 0=up).
        const tryYdotool = await execAndCheck('ydotool key 29:1 47:1 47:0 29:0');
        if (!tryYdotool) {
          throw new Error('Insertion impossible : ni wtype ni ydotool ne fonctionnent.');
        }
      }
    } else {
      await new Promise<void>((resolve, reject) => exec('xdotool key ctrl+v', (err) => {
        if (err) { reject(err); return; }
        resolve();
      }));
    }
  }
}

/** Run a shell command and resolve true on exit 0, false on any error. */
function execAndCheck(cmd: string): Promise<boolean> {
  return new Promise((resolve) => {
    exec(cmd, (err) => resolve(!err));
  });
}

/**
 * macOS-only: detect whether the app has been granted Accessibility permission.
 * Without it, osascript runs but the keystroke is silently swallowed by the OS
 * — the user sees nothing pasted with no visible error. We probe at boot and
 * log a clear warning so the user knows to enable it in System Settings.
 *
 * Returns true if permission appears granted, false otherwise. The check is
 * best-effort: if osascript itself fails we err on the side of "probably ok"
 * to avoid false negatives.
 */
export async function checkMacAccessibility(): Promise<boolean> {
  if (platform() !== 'darwin') return true;
  return new Promise((resolve) => {
    // `System Events` requires Accessibility. A no-op query (count processes)
    // returns an error string with code -1719 or -25211 if denied.
    exec(
      `osascript -e 'tell application "System Events" to count processes'`,
      { timeout: 3000 },
      (err, _stdout, stderr) => {
        const msg = (stderr || err?.message || '').toLowerCase();
        const denied =
          msg.includes('not authorized') ||
          msg.includes('-1719') ||
          msg.includes('-25211') ||
          msg.includes('assistive');
        if (denied) {
          console.warn(
            '[inject] macOS Accessibility permission NOT granted — paste will fail silently. ' +
              'Enable Parlys in System Settings → Privacy & Security → Accessibility.',
          );
          resolve(false);
          return;
        }
        resolve(true);
      },
    );
  });
}

/**
 * Native Windows paste via koffi. Returns true on success, false if
 * koffi is unavailable (caller should fall back).
 *
 * Flow (all synchronous native calls, no process spawn):
 *   1. SetForegroundWindow(hwnd)  —  bring target app to foreground
 *   2. ShowWindow(hwnd, SW_SHOW)  —  in case it was minimised
 *   3. Wait ~40 ms for the OS to commit the focus change
 *   4. keybd_event Ctrl down, V down, V up, Ctrl up  —  delivers Ctrl+V
 *      to the active app (which is now the target).
 *
 * Total latency ~50-80 ms and no visible UI change anywhere.
 */
/**
 * Force `targetHwnd` to the foreground even when the calling process
 * isn't itself foreground (which is the normal Parlys state — the
 * pill is shown via `showInactive` and the main process never owns
 * focus). A naked `SetForegroundWindow` from a non-foreground process
 * is blocked by Windows' focus-stealing prevention.
 *
 * The workaround is the well-known `AttachThreadInput` trick: while
 * our message thread is "attached" to the foreground thread's input
 * queue, we share its focus rights, so `SetForegroundWindow` succeeds.
 * We detach immediately afterwards — leaving threads attached would
 * make our keyboard input route through the wrong thread for the rest
 * of the session.
 *
 * No-ops if the target is already foreground.
 */
// Returns true if it actually changed the foreground (un-minimised or
// SetForegroundWindow'd), false if the target was already foreground (the
// common pill case, where showInactive never stole focus). Callers use this
// to skip the focus-settle delay when nothing needs to settle.
async function forceFocus(w: any, hwnd: string): Promise<boolean> {
  try {
    const h = BigInt(hwnd);
    if (!w.IsWindow(h)) return false;
    let changed = false;
    if (w.IsIconic(h)) { w.ShowWindow(h, 9 /* SW_RESTORE */); changed = true; }

    const currentFgPtr = w.GetForegroundWindow();
    const currentFg = pointerToHwnd(currentFgPtr, w);
    if (currentFg === hwnd) {
      diagLog(`already foreground (${hwnd})`);
      return changed;
    }

    // Plain SetForegroundWindow first — sometimes it just works (the
    // calling process IS allowed if it just received a hotkey via
    // RegisterHotKey, which globalShortcut uses).
    let ok = w.SetForegroundWindow(h);
    if (ok) { diagLog(`SetForegroundWindow ok (no attach)`); return true; }

    // Failed — attach to the foreground thread's input queue so the OS
    // treats us as the foreground process while we re-issue the call.
    const fgThreadId = w.GetWindowThreadProcessId(BigInt(currentFg || '0'), null);
    const ourThreadId = w.GetCurrentThreadId();
    if (fgThreadId && fgThreadId !== ourThreadId) {
      w.AttachThreadInput(ourThreadId, fgThreadId, 1);
      try {
        w.BringWindowToTop(h);
        ok = w.SetForegroundWindow(h);
        diagLog(`SetForegroundWindow after attach: ${ok}`);
      } finally {
        w.AttachThreadInput(ourThreadId, fgThreadId, 0);
      }
    } else {
      diagLog(`could not get fg thread id (current=${currentFg})`);
    }
    if (!ok) diagLog('SetForegroundWindow refused; foreground will be verified before dispatch');
    return true; // we attempted a foreground change
  } catch (e: any) {
    console.warn('[inject] forceFocus error:', e?.message || e);
    return false;
  }
}

function assertTargetForeground(w: any, hwnd: string | null): asserts hwnd is string {
  if (!hwnd || !w.IsWindow(BigInt(hwnd))) throw new Error('Insertion annulée : la fenêtre cible a été fermée.');
  if (pointerToHwnd(w.GetForegroundWindow(), w) !== hwnd) {
    throw new Error('Insertion annulée : le focus ne correspond plus à la fenêtre cible.');
  }
}

async function sendPasteNative(hwnd: string | null): Promise<boolean> {
  const w = getWin32();
  if (!w || !w.SendInput) return false;
  if (!hwnd) throw new Error('Insertion annulée : aucune fenêtre cible identifiée.');
  const changed = await forceFocus(w, hwnd);
  if (changed) await new Promise(resolve => setTimeout(resolve, 25));
  await waitModifiersReleased(w);
  assertTargetForeground(w, hwnd);
  const inputs = [
    w.makeKeyInput(VK.CONTROL, 0, 0),
    w.makeKeyInput(VK.V, 0, 0),
    w.makeKeyInput(VK.V, 0, VK.KEYEVENTF_KEYUP),
    w.makeKeyInput(VK.CONTROL, 0, VK.KEYEVENTF_KEYUP),
  ];
  const sent = w.SendInput(inputs.length, inputs, w.inputStructSize);
  if (sent !== inputs.length) {
    // Release keys only; never replay Ctrl+V after a partial dispatch.
    try {
      w.keybd_event(VK.V, 0, VK.KEYEVENTF_KEYUP, 0);
      w.keybd_event(VK.CONTROL, 0, VK.KEYEVENTF_KEYUP, 0);
    } catch { /* preserve the original failure */ }
    throw new Error(`Insertion automatique incomplète (${sent}/${inputs.length} événements). Le texte reste dans le presse-papiers.`);
  }
  // Enqueueing is confirmed; the target app still has to consume Ctrl+V.
  // Keep the clipboard stable before a queued insertion may overwrite it.
  await new Promise(resolve => setTimeout(resolve, 50));
  return true;
}
/**
 * Type `text` into the target window one Unicode codepoint at a time via
 * SendInput with KEYEVENTF_UNICODE. Works in EVERY input target — regular
 * text fields AND terminal TUI apps (Claude Code, vim, tmux, REPL) that
 * read keystrokes via ReadConsoleInput in raw mode and never translate
 * Ctrl+V to a clipboard paste.
 *
 * Cost: ~50 µs per character of OS overhead. A typical 200-char dictation
 * lands in ~10 ms total, imperceptible.
 *
 * Newlines (\n) are emitted as a VK_RETURN press+release pair rather than
 * a Unicode U+000A because TUI line editors react more reliably to the
 * scancode form ("press Enter to submit" semantics).
 */
async function sendTextNative(text: string, hwnd: string | null): Promise<boolean> {
  const w = getWin32();
  if (!w || !w.SendInput) { diagLog('SendInput unavailable, returning false'); return false; }

  try {
    let focusChanged = false;
    if (hwnd) {
      focusChanged = await forceFocus(w, hwnd);
    }
    // Re-sample foreground RIGHT before typing so the diag log shows
    // whether our focus dance actually landed on the target.
    try {
      const ptr = w.GetForegroundWindow();
      const fg = pointerToHwnd(ptr, w);
      diagLog(`pre-type foreground=${fg} target=${hwnd}`);
    } catch {}
    // Only pay the focus-settle delay when we actually changed the foreground.
    // The pill uses showInactive and never steals focus, so for the primary
    // TUI/Claude-Code use case the target is already foreground → 0 ms wait,
    // eliminating ~40 ms of dead time on every typed paste.
    if (focusChanged) await new Promise((r) => setTimeout(r, 25));

    // CRITICAL: if the user still physically holds the hotkey modifiers
    // (Ctrl+Shift+Space release lags the speculative paste by 50-150 ms),
    // every KEYEVENTF_UNICODE event below would reach the target app as
    // Ctrl+Shift+<char> — one shortcut per character. Wait until the
    // modifiers are up before typing.
    await waitModifiersReleased(w);
    assertTargetForeground(w, hwnd);

    const KEYBDINPUT = (w as any)._KEYBDINPUT;
    const VK_RETURN = 0x0D;
    // Use the BMP path for codepoints ≤ 0xFFFF. Higher codepoints (emoji,
    // some CJK) need UTF-16 surrogate pairs — we expand via codePointAt and
    // emit each 16-bit code unit as its own SendInput event. The OS
    // reassembles the surrogate pair into the original codepoint.
    const codeUnits: number[] = [];
    for (const ch of text.replace(/\r\n?/g, '\n')) {
      const cp = ch.codePointAt(0)!;
      if (ch === '\n') {
        codeUnits.push(-VK_RETURN); // negative sentinel = use VK, not Unicode
        continue;
      }
      if (cp <= 0xFFFF) {
        codeUnits.push(cp);
      } else {
        // Surrogate pair
        const offset = cp - 0x10000;
        codeUnits.push(0xD800 + (offset >> 10));
        codeUnits.push(0xDC00 + (offset & 0x3FF));
      }
    }

    // Batch into chunks of 64 events (one event = press+release pair).
    // SendInput accepts an array — fewer calls = less context-switch overhead.
    const BATCH = 64;
    const inputs: any[] = [];
    const flush = () => {
      if (inputs.length === 0) return;
      assertTargetForeground(w, hwnd);
      // koffi marshals the JS array directly into a contiguous block of
      // `KEYBDINPUT_pad`-shaped structs because that's how we declared the
      // SendInput signature in win32.ts.
      const sent = w.SendInput(inputs.length, inputs, w.inputStructSize);
      if (sent !== inputs.length) {
        diagLog(`SendInput partial: ${sent}/${inputs.length}`);
        if (sent > 0 && sent % 2 === 1) {
          // Release the accepted final keydown, without replaying text.
          const last = inputs[sent - 1];
          try {
            w.SendInput(1, [w.makeKeyInput(last.wVk, last.wScan, last.dwFlags | VK.KEYEVENTF_KEYUP)], w.inputStructSize);
          } catch { /* preserve the original failure */ }
        }
        throw new Error(`Insertion automatique incomplète (${sent}/${inputs.length} événements). Du texte peut déjà avoir été inséré : aucun nouvel essai automatique.`);
      }
      inputs.length = 0;
    };
    void KEYBDINPUT; // referenced for clarity — struct is what SendInput marshals
    for (const cu of codeUnits) {
      if (cu < 0) {
        // VK key (Enter) — use scancode-free virtual-key path
        const vk = -cu;
        inputs.push(w.makeKeyInput(vk, 0, 0));
        inputs.push(w.makeKeyInput(vk, 0, VK.KEYEVENTF_KEYUP));
      } else {
        inputs.push(w.makeKeyInput(0, cu, VK.KEYEVENTF_UNICODE));
        inputs.push(w.makeKeyInput(0, cu, VK.KEYEVENTF_UNICODE | VK.KEYEVENTF_KEYUP));
      }
      if (inputs.length >= BATCH && !(cu >= 0xD800 && cu <= 0xDBFF)) {
        flush();
        // A long burst can fill the target's message queue while SendInput
        // still reports success. Pace lengthy typing and recheck focus at
        // each flush so the target has time to consume its input.
        if (codeUnits.length > 1024) await new Promise(resolve => setTimeout(resolve, 40));
      }
    }
    flush();
    diagLog(`sendTextNative typed ${text.length} chars`);
    return true;
  } catch (err: any) {
    diagLog(`sendTextNative error: ${err?.message || err}`);
    console.warn('[inject] sendTextNative error:', err?.message || err);
    throw err;
  }
}

/**
 * PowerShell fallback when koffi isn't available. Kept intentionally minimal
 * and with windowsHide — may still produce a brief flash on some systems,
 * which is why the native path is strongly preferred.
 */
function sendPastePowerShell(hwnd: string | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = [
      `$ErrorActionPreference = 'Stop';`,
      `Add-Type -Namespace Parlys -Name U -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr hWnd); [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool IsWindow(System.IntPtr hWnd); [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);';`,
      `Add-Type -AssemblyName System.Windows.Forms;`,
      `$targetWindow = [IntPtr]${hwnd};`,
      `if (-not [Parlys.U]::IsWindow($targetWindow)) { throw 'Fenetre cible fermee' };`,
      `if ([Parlys.U]::GetForegroundWindow() -ne $targetWindow) { if (-not [Parlys.U]::SetForegroundWindow($targetWindow)) { throw 'Focus cible refuse' }; Start-Sleep -Milliseconds 60 };`,
      `$startTime = [DateTime]::UtcNow; do { $heldKeys = @(16, 17, 18, 91, 92 | Where-Object { ([Parlys.U]::GetAsyncKeyState($_) -band 32768) -ne 0 }); if ($heldKeys.Count -eq 0) { break }; if (([DateTime]::UtcNow - $startTime).TotalMilliseconds -ge 800) { throw 'Touches de raccourci encore enfoncees' }; Start-Sleep -Milliseconds 5 } while ($true);`,
      `if (-not [Parlys.U]::IsWindow($targetWindow) -or [Parlys.U]::GetForegroundWindow() -ne $targetWindow) { throw 'Focus cible perdu' };`,
      `[System.Windows.Forms.SendKeys]::SendWait('^v');`,
      `Start-Sleep -Milliseconds 50;`,
    ].join(' ');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], { windowsHide: true, timeout: 5000 }, (err) => {
      if (err) { reject(err); return; }
      resolve();
    });
  });
}
