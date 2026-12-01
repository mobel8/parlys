// A hidden, isolated runtime check. Never opens a real microphone or changes
// clipboard, global shortcuts, focus, or the user's Parlys profile.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

if (!process.versions.electron) {
  const { spawn } = require('node:child_process');
  const executable = process.env.PARLYS_TEST_ELECTRON || require('electron');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(executable, [__filename], { env, windowsHide: true, stdio: 'inherit' });
  const timer = setTimeout(() => { child.kill(); process.exitCode = 1; }, 30_000);
  child.on('error', (err) => { clearTimeout(timer); console.error(err); process.exitCode = 1; });
  child.on('exit', (code) => { clearTimeout(timer); process.exitCode = code || 0; });
} else {
  const { app, BrowserWindow, ipcMain } = require('electron');
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'parlys-runtime-')));
  app.whenReady().then(async () => {
    const koffi = require('koffi');
    if (process.platform === 'win32') {
      const kernel32 = koffi.load('kernel32.dll');
      const getProcessId = kernel32.func('uint32_t __stdcall GetCurrentProcessId()');
      assert.equal(getProcessId(), process.pid);
    }
    ipcMain.handle('parlys:getSettings', () => ({ runtimeSmoke: true }));
    const win = new BrowserWindow({
      show: false, skipTaskbar: true, focusable: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
        preload: path.join(__dirname, '../dist/main/preload.js') },
    });
    win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    win.webContents.session.setPermissionCheckHandler(() => false);
    const errors = [];
    win.webContents.on('preload-error', (_event, _path, error) => errors.push(error.message));
    win.webContents.on('render-process-gone', (_event, details) => errors.push(details.reason));
    await win.loadURL('data:text/html,<meta charset="utf-8"><p>Runtime smoke</p>');
    const bridge = await win.webContents.executeJavaScript(`(async () => ({
      nodeHidden: typeof window.require === 'undefined',
      settings: await window.parlys.getSettings(),
      audioWorklet: typeof AudioWorkletNode === 'function',
      offlineAudio: typeof OfflineAudioContext === 'function'
    }))()`);
    assert.deepEqual(errors, []);
    assert.equal(bridge.nodeHidden, true);
    assert.equal(bridge.settings.runtimeSmoke, true);
    assert.equal(bridge.offlineAudio, true);
    console.log(JSON.stringify({ ok: true, electron: process.versions.electron,
      chromium: process.versions.chrome, node: process.versions.node,
      koffi: koffi.version, sandboxBridge: true, ...bridge }));
    win.destroy();
    app.quit();
  }).catch((err) => { console.error(err); app.exit(1); });
}
