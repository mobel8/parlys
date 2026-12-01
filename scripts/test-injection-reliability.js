'use strict';
// All Win32, clipboard and process operations are mocked. No real keypresses.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const tests = [];
const test = (name, run) => tests.push({ name, run });

function harness(options = {}) {
  let now = 0;
  const state = { target: '100', foreground: '100', clipboard: '', writes: [], sends: [], keys: [], commands: [], ...options };
  const VK = { SHIFT: 16, CONTROL: 17, MENU: 18, LWIN: 91, RWIN: 92, V: 86, KEYEVENTF_KEYUP: 2, KEYEVENTF_UNICODE: 4 };
  const w = {
    IsWindow: () => state.valid !== false,
    IsIconic: () => false, ShowWindow() {},
    GetForegroundWindow: () => state.foreground,
    SetForegroundWindow: hwnd => { if (state.focusDenied) return 0; state.foreground = String(hwnd); return 1; },
    GetWindowThreadProcessId: () => 2, GetCurrentThreadId: () => 1,
    AttachThreadInput: () => 1, BringWindowToTop() {},
    GetAsyncKeyState: key => options.keyState ? options.keyState(key, state) : 0,
    makeKeyInput: (wVk, wScan, dwFlags) => ({ wVk, wScan, dwFlags }), inputStructSize: 40,
    SendInput: (count, inputs) => {
      const call = { count, inputs: inputs.map(input => ({ ...input })), clipboard: state.clipboard, foreground: state.foreground };
      state.sends.push(call);
      return options.send ? options.send(call, state) : count;
    },
    keybd_event: (...args) => state.keys.push(args),
  };
  if (options.noSendInput) delete w.SendInput;
  const child = {
    exec(command, settings, callback) {
      if (typeof settings === 'function') callback = settings;
      state.commands.push({ command, settings }); callback(options.commandError || null, '', '');
    },
    execFile(file, args, settings, callback) {
      state.commands.push({ file, args, settings }); callback(options.commandError || null, '', '');
    },
  };
  const requireMock = name => {
    if (name === 'electron') return {
      app: { getPath: () => root },
      clipboard: { writeText: text => { state.clipboard = text; state.writes.push(text); } },
      BrowserWindow: { getAllWindows: () => [] },
    };
    if (name === 'child_process') return child;
    if (name === 'os') return { platform: () => options.os || 'win32' };
    if (name === 'fs') return { appendFileSync() {} };
    if (name === 'path') return path;
    if (name === './focus') return { getLastExternalHwnd: () => state.target };
    if (name === './win32') return { VK, getWin32: () => options.noNative ? null : w, pointerToHwnd: value => value };
    if (name === './validate') return { sanitizeInjectionText: text => text };
    if (name === './config') return { getSettings: () => ({ injectMode: options.mode || 'paste' }) };
    throw new Error(`Unexpected import ${name}`);
  };
  const filename = path.join(root, 'src/main/services/injection.ts');
  const sourceText = process.env.INJECTION_TEST_BASELINE
    ? execFileSync('git', ['show', `${process.env.INJECTION_TEST_BASELINE}:src/main/services/injection.ts`], { cwd: root, encoding: 'utf8' })
    : fs.readFileSync(filename, 'utf8');
  const source = ts.transpileModule(sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = vm.createContext({
    Buffer, process: { env: {} }, console: { log() {}, warn() {} },
    Date: class extends Date { static now() { return now; } },
    setTimeout: (cb, ms) => { now += ms; Promise.resolve().then(cb); return 1; },
  });
  const module = { exports: {} };
  vm.runInContext(`(function(require,module,exports){${source}\n})`, context, { filename })(requireMock, module, module.exports);
  return { ...module.exports, state, VK };
}

test('missing target leaves clipboard available and dispatches no keystrokes', async () => {
  const h = harness({ target: null });
  await assert.rejects(h.injectText('bonjour'), /cible/);
  assert.equal(h.state.clipboard, 'bonjour'); assert.equal(h.state.sends.length, 0); assert.equal(h.state.commands.length, 0);
});
test('closed target never pastes into the current unrelated window', async () => {
  const h = harness({ valid: false, foreground: '200' });
  await assert.rejects(h.injectText('bonjour'), /fermée/);
  assert.equal(h.state.sends.length, 0); assert.equal(h.state.keys.length, 0); assert.equal(h.state.commands.length, 0);
});
test('focus refused by Windows prevents paste and all fallbacks', async () => {
  const h = harness({ focusDenied: true, foreground: '200' });
  await assert.rejects(h.injectText('bonjour'), /focus/);
  assert.equal(h.state.sends.length, 0); assert.equal(h.state.keys.length, 0); assert.equal(h.state.commands.length, 0);
});
test('focus is verified again after waiting for shortcut release', async () => {
  let first = true;
  const h = harness({ keyState: (key, state) => {
    if (key === 17 && first) { first = false; state.foreground = '200'; return 0x8000; }
    return 0;
  } });
  await assert.rejects(h.injectText('bonjour'), /focus/); assert.equal(h.state.sends.length, 0);
});
test('held modifiers do not become forced shortcuts or synthetic releases', async () => {
  const h = harness({ keyState: key => key === 17 ? 0x8000 : 0 });
  await assert.rejects(h.injectText('bonjour'), /enfoncées/);
  assert.equal(h.state.sends.length, 0); assert.equal(h.state.keys.length, 0);
});
test('partially typed text is reported and never retried as a full paste', async () => {
  const h = harness({ mode: 'type', send: (call, state) => state.sends.length === 1 ? call.count : 2 });
  await assert.rejects(h.injectText('a'.repeat(80)), /incomplète/);
  assert.equal(h.state.sends.length, 2); assert.equal(h.state.commands.length, 0); assert.equal(h.state.keys.length, 0);
});
test('typing exception after a successful batch cannot paste duplicate text', async () => {
  const h = harness({ mode: 'type', send: (call, state) => { if (state.sends.length > 1) throw new Error('driver failure'); return call.count; } });
  await assert.rejects(h.injectText('a'.repeat(80)), /driver failure/);
  assert.equal(h.state.sends.length, 2); assert.equal(h.state.commands.length, 0); assert.equal(h.state.keys.length, 0);
});
test('focus lost between typed batches aborts before the next characters', async () => {
  const h = harness({ mode: 'type', send: (call, state) => { state.foreground = '200'; return call.count; } });
  await assert.rejects(h.injectText('a'.repeat(80)), /focus/); assert.equal(h.state.sends.length, 1);
});
test('partial Ctrl+V releases keys without replaying paste', async () => {
  const h = harness({ send: () => 2 }); await assert.rejects(h.injectText('bonjour'), /incomplète/);
  assert.equal(h.state.sends.length, 1); assert.equal(h.state.commands.length, 0);
  assert.ok(h.state.keys.every(args => args[2] === h.VK.KEYEVENTF_KEYUP));
});
test('UTF-16 emoji and CRLF survive typing as one codepoint and one newline', async () => {
  const h = harness({ mode: 'type' }); await h.injectText('A😀\r\nB');
  const downs = h.state.sends.flatMap(call => call.inputs).filter(input => !(input.dwFlags & h.VK.KEYEVENTF_KEYUP));
  assert.deepEqual(downs.map(input => input.wScan || -input.wVk), [65, 0xD83D, 0xDE00, -13, 66]);
});
test('concurrent pastes preserve each clipboard payload and original target', async () => {
  const h = harness(); const first = h.injectText('premier');
  h.state.target = '200'; const second = h.injectText('second');
  await Promise.all([first, second]);
  assert.deepEqual(h.state.sends.map(call => [call.clipboard, call.foreground]), [['premier', '100'], ['second', '200']]);
});
test('one failed insertion cannot poison the queue for the next request', async () => {
  const h = harness({ target: null }); const first = h.injectText('premier');
  h.state.target = '100'; const second = h.injectText('second');
  await assert.rejects(first, /cible/); await second;
  assert.equal(h.state.sends.length, 1); assert.equal(h.state.sends[0].clipboard, 'second');
});
test('unavailable native typing falls back once with verified hidden PowerShell dispatch', async () => {
  const h = harness({ mode: 'type', noNative: true }); await h.injectText('bonjour');
  assert.equal(h.state.commands.length, 1);
  const command = h.state.commands[0]; assert.equal(command.file, 'powershell.exe'); assert.equal(command.settings.windowsHide, true);
  const script = Buffer.from(command.args.at(-1), 'base64').toString('utf16le');
  assert.ok(script.includes('GetForegroundWindow')); assert.ok(script.includes('IsWindow')); assert.ok(script.includes("throw 'Focus cible perdu'"));
  assert.ok(script.indexOf("throw 'Focus cible perdu'") < script.indexOf('SendWait'));
  if (process.platform === 'win32' && process.env.INJECTION_PARSE_POWERSHELL === '1') {
    // Parse only: never execute Add-Type, focus changes or SendWait.
    const parseOnly = `$tokens = $null; $syntaxErrors = $null; [System.Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${command.args.at(-1)}')), [ref]$tokens, [ref]$syntaxErrors) | Out-Null; if ($syntaxErrors.Count) { throw ($syntaxErrors | Out-String) }`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', parseOnly], { windowsHide: true, timeout: 30000 });
  }
});
test('PowerShell fallback failure propagates instead of claiming insertion succeeded', async () => {
  const h = harness({ noNative: true, commandError: new Error('Focus cible perdu') });
  await assert.rejects(h.injectText('bonjour'), /Focus cible perdu/); assert.equal(h.state.commands.length, 1);
});
for (const os of ['darwin', 'linux']) {
  test(`${os}: failed paste process is not a successful insertion`, async () => {
    const h = harness({ os, commandError: new Error('permission denied') });
    await assert.rejects(h.injectText('bonjour'), /permission denied/);
  });
}

(async () => {
  let failures = 0;
  for (const { name, run } of tests) {
    try { await run(); console.log(`PASS ${name}`); }
    catch (error) { failures++; console.error(`FAIL ${name}\n${error.stack}`); }
  }
  console.log(`${tests.length - failures}/${tests.length} injection reliability tests passed`);
  process.exitCode = failures ? 1 : 0;
})();
