const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ts = require('typescript');

test('a downloaded update remains installable when a periodic check fires', async () => {
  const updater = new EventEmitter();
  let checks = 0;
  let downloads = 0;
  let installs = 0;
  updater.checkForUpdates = async () => { checks++; };
  updater.downloadUpdate = async () => { downloads++; };
  updater.quitAndInstall = () => { installs++; };
  const source = fs.readFileSync(path.join(__dirname, '../src/main/updater.ts'), 'utf8');
  const context = vm.createContext({ exports: {}, setTimeout() {}, setInterval() {},
    require: (name) => {
      if (name === 'electron') return { app: { isPackaged: true }, BrowserWindow: { getAllWindows: () => [] } };
      if (name === 'electron-updater') return { autoUpdater: updater };
      return { IPC: { ON_UPDATER_STATE: 'state' } };
    },
  });
  vm.runInContext(ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } }).outputText, context);
  context.exports.initUpdater();
  updater.emit('update-available', { version: '2.0.0' });
  assert.equal(context.exports.getUpdaterState().phase, 'downloading');
  await context.exports.checkForUpdates();
  assert.equal(checks, 0);
  assert.equal(downloads, 1);
  updater.emit('update-downloaded', { version: '2.0.0' });
  await context.exports.checkForUpdates();
  assert.equal(context.exports.getUpdaterState().phase, 'ready');
  context.exports.installAndRestart();
  assert.equal(installs, 1);
});
