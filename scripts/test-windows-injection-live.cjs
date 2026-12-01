'use strict';
// Real Windows SendInput/clipboard integration. Two isolated Electron processes:
// one owns the disposable target, the other loads the actual injection service.
// Only config and target selection are fixed by the harness. No user app is typed into.
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const role = process.argv.find(a => a.startsWith('--injection-role='))?.split('=')[1];
const directory = process.env.PARLYS_INJECTION_TEST_DIR;

if (!process.versions.electron) {
  if (process.platform !== 'win32') throw Error('Windows only');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parlys-injection-live-'));
  const env = { ...process.env, PARLYS_INJECTION_TEST_DIR: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [__filename, '--injection-role=injector'], {
    cwd: ROOT, env, windowsHide: true, stdio: 'inherit',
  });
  child.on('exit', code => { console.log('Injection diagnostics:', dir); process.exitCode = code || 0; });
} else {
  const { app, BrowserWindow } = require('electron');
  app.setPath('userData', path.join(directory, role));
  app.whenReady().then(async () => {
    if (role === 'target') {
      const win = new BrowserWindow({ width: 700, height: 280, title: 'Parlys — isolated insertion test',
        webPreferences: { contextIsolation: true, sandbox: true } });
      let navigations = 0;
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`
        <title>Parlys insertion test</title><form><textarea autofocus style="width:95%;height:170px"></textarea>
        <button type="submit">Test only</button></form><script>
        window.submissions=0;window.enters=0;
        document.querySelector('form').onsubmit=e=>{e.preventDefault();window.submissions++};
        document.querySelector('textarea').onkeydown=e=>{if(e.key==='Enter')window.enters++};
        </script>`));
      win.webContents.on('will-navigate', e => { e.preventDefault(); navigations++; });
      const hwnd = win.getNativeWindowHandle().readBigUInt64LE().toString();
      fs.writeFileSync(path.join(directory, 'ready.json'), JSON.stringify({ hwnd }));
      let last = 0, busy = false;
      setInterval(async () => {
        if (busy) return;
        let command; try { command = JSON.parse(fs.readFileSync(path.join(directory, 'command.json'), 'utf8')); } catch { return; }
        if (command.id <= last) return;
        busy = true; last = command.id;
        try {
          let result;
          if (command.action === 'reset') {
            win.show(); win.focus();
            await win.webContents.executeJavaScript(`document.querySelector('textarea').value='';window.submissions=0;window.enters=0;document.querySelector('textarea').focus()`);
            result = true;
          } else if (command.action === 'read') {
            result = await win.webContents.executeJavaScript(`({text:document.querySelector('textarea').value,submissions:window.submissions,enters:window.enters})`);
            result.navigations = navigations;
          } else if (command.action === 'quit') {
            fs.writeFileSync(path.join(directory, 'response.json'), JSON.stringify({ id: command.id, result: true }));
            app.quit(); return;
          }
          fs.writeFileSync(path.join(directory, 'response.json'), JSON.stringify({ id: command.id, result }));
        } catch (e) { fs.writeFileSync(path.join(directory, 'response.json'), JSON.stringify({ id: command.id, error: e.message })); }
        finally { busy = false; }
      }, 15);
      return;
    }
    const native = require('../dist/main/services/win32.js');
    const w = native.getWin32(); assert.ok(w, 'Native Win32 available');
    const originalForeground = native.pointerToHwnd(w.GetForegroundWindow(), w);
    const clipboardOwner = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    const clipboard = nativeClipboard(w, clipboardOwner.getNativeWindowHandle().readBigUInt64LE());
    const saved = await clipboard.snapshot(); // Refuse unsupported handles before any mutation.
    let child, id = 0;
    const results = [];
    async function rpc(action) {
      const request = ++id;
      fs.writeFileSync(path.join(directory, 'command.json'), JSON.stringify({ id: request, action }));
      const deadline = Date.now() + (action === 'read' ? 90000 : 15000);
      while (Date.now() < deadline) {
        let value; try { value = JSON.parse(fs.readFileSync(path.join(directory, 'response.json'), 'utf8')); } catch {}
        if (value?.id === request) { if (value.error) throw Error(value.error); return value.result; }
        await sleep(20);
      }
      throw Error('Target RPC timeout: ' + action);
    }
    try {
      child = spawn(process.execPath, [__filename, '--injection-role=target'], {
        cwd: ROOT, env: process.env, windowsHide: true, stdio: 'ignore',
      });
      let target; const deadline = Date.now() + 15000;
      while (!target && Date.now() < deadline) {
        try { target = JSON.parse(fs.readFileSync(path.join(directory, 'ready.json'), 'utf8')); } catch { await sleep(50); }
      }
      assert.ok(target, 'Isolated target started');
      const focus = require('../dist/main/services/focus.js');
      focus.getLastExternalHwnd = () => target.hwnd;
      const config = require('../dist/main/services/config.js');
      let mode = 'paste'; config.getSettings = () => ({ injectMode: mode });
      const { injectText } = require('../dist/main/services/injection.js');
      for (const candidate of ['paste', 'type']) {
        mode = candidate;
        for (const size of [540, 1000, 10000]) {
          const line = size === 540 ? 'Une longue phrase française, avec accents et ponctuation. ' : 'Première ligne française, accents éèçà et emoji 😀.\nDeuxième ligne : vérifier la fin.\n';
          const expected = (line.repeat(Math.ceil(size / line.length)) + ' FIN').slice(0, size - 4) + ' FIN';
          await rpc('reset');
          w.SetForegroundWindow(BigInt(target.hwnd));
          await sleep(100);
          assert.equal(native.pointerToHwnd(w.GetForegroundWindow(), w), target.hwnd, 'Only owned target receives input');
          let error; const t0 = Date.now();
          try { await injectText(expected); } catch (e) { error = e.message; }
          let actual;
          const end = Date.now() + 90000;
          do { await sleep(60); actual = await rpc('read'); } while (!error && actual.text.length < expected.length && Date.now() < end);
          const result = { mode, size, received: actual.text.length, exact: actual.text === expected,
            elapsedMs: Date.now() - t0, submissions: actual.submissions, enters: actual.enters,
            navigations: actual.navigations, ...(error ? { error } : {}) };
          results.push(result); console.log(JSON.stringify(result));
          assert.equal(actual.submissions, 0); assert.equal(actual.navigations, 0);
          assert.equal(error, undefined);
          assert.equal(actual.text, expected);
          if (mode === 'paste') assert.equal(actual.enters, 0);
        }
      }
    } finally {
      if (child) { try { await rpc('quit'); } catch {} if (child.exitCode === null) child.kill(); }
      await clipboard.restore(saved);
      if (originalForeground && w.IsWindow(BigInt(originalForeground))) w.SetForegroundWindow(BigInt(originalForeground));
      fs.writeFileSync(path.join(directory, 'results.json'), JSON.stringify(results, null, 2));
    }
    assert.ok(results.length === 6); app.quit();
  }).catch(e => { console.error(e); app.exit(1); });
}

// Preserve ALL current HGLOBAL clipboard formats, including private formats,
// without logging their contents. Bitmap/metafile/palette handles need separate
// ownership rules: fail before testing instead of silently dropping user data.
function nativeClipboard(w, owner) {
  const u = w.user32, k = w.koffi.load('kernel32.dll'), ffi = w.koffi;
  const open = u.func('int __stdcall OpenClipboard(void*)');
  const close = u.func('int __stdcall CloseClipboard()');
  const enumerate = u.func('uint32_t __stdcall EnumClipboardFormats(uint32_t)');
  const get = u.func('void* __stdcall GetClipboardData(uint32_t)');
  const set = u.func('void* __stdcall SetClipboardData(uint32_t, void*)');
  const empty = u.func('int __stdcall EmptyClipboard()');
  const size = k.func('uintptr_t __stdcall GlobalSize(void*)');
  const lock = k.func('void* __stdcall GlobalLock(void*)');
  const unlock = k.func('int __stdcall GlobalUnlock(void*)');
  const alloc = k.func('void* __stdcall GlobalAlloc(uint32_t, uintptr_t)');
  const free = k.func('void* __stdcall GlobalFree(void*)');
  async function acquired(run) {
    for (let i = 0; i < 50; i++) {
      if (open(owner)) { try { return run(); } finally { close(); } }
      await sleep(20);
    }
    throw Error('Clipboard busy; aborting test');
  }
  return {
    snapshot: () => acquired(() => {
      const formats = [];
      for (let format = enumerate(0); format; format = enumerate(format)) {
        if ([2,3,9,14,0x82,0x83,0x8e].includes(format)) throw Error('Clipboard contains a non-HGLOBAL format; not modifying it');
        const handle = get(format), length = Number(size(handle));
        if (!length || length > 64 * 1024 * 1024) throw Error('Clipboard format cannot be safely snapshotted');
        const pointer = lock(handle); assert.ok(pointer);
        try { formats.push({ format, bytes: Buffer.from(ffi.decode(pointer, 'uint8_t', length)) }); }
        finally { unlock(handle); }
      }
      return formats;
    }),
    restore: formats => acquired(() => {
      assert.ok(empty(), 'Clear test clipboard');
      for (const { format, bytes } of formats) {
        const handle = alloc(2, bytes.length); assert.ok(handle);
        const pointer = lock(handle); assert.ok(pointer);
        ffi.encode(pointer, 'uint8_t', bytes, bytes.length); unlock(handle);
        if (!set(format, handle)) { free(handle); throw Error('Unable to restore clipboard format ' + format); }
      }
    }),
  };
}
