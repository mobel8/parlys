const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '../src/main/index.ts'), 'utf8');
const tree = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
const functions = tree.statements.filter((statement) => ts.isFunctionDeclaration(statement)
  && ['waitForFirstPaint', 'createWindow', 'swapDensity', 'disposeCtx', 'beginDictation', 'finishDictation'].includes(statement.name?.text));
const code = ts.transpileModule(`let current = null; let swapInFlight = null; ${functions.map((fn) => fn.getText(tree)).join('\n')}
globalThis.api = { waitForFirstPaint, createWindow, swapDensity, beginDictation, finishDictation, getCurrent: () => current };`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function harness({ rejectLoad = false } = {}) {
  const ipcMain = new EventEmitter();
  const windows = [];
  let settings = { density: 'comfortable' };
  let loading = 0;
  let maxLoading = 0;
  const buildWindow = (density) => {
    const win = new EventEmitter();
    win.webContents = { send() {} };
    win.isDestroyed = () => !!win.destroyed;
    win.isVisible = () => false;
    win.show = win.showInactive = () => { win.shown = true; };
    win.destroy = () => { win.destroyed = true; win.emit('closed'); };
    const ctx = { win, density, disposed: false, pillMoveTimer: null };
    windows.push(ctx);
    return ctx;
  };
  const context = vm.createContext({
    ipcMain, buildWindow, app: {}, console: { warn() {} }, setTimeout, clearTimeout,
    setImmediate: (callback) => callback(), process: { env: {}, argv: [] },
    getSettings: () => settings, setSettings: (patch) => { settings = { ...settings, ...patch }; },
    registerOwnWindow() {}, unregisterOwnWindow() {},
    loadRenderer: async (ctx) => {
      loading++;
      maxLoading = Math.max(loading, maxLoading);
      await new Promise((resolve) => setTimeout(resolve, 5));
      loading--;
      if (rejectLoad) throw new Error('load failed');
      // Reproduces real loadFile semantics: both events can precede resolution.
      ctx.win.emit('ready-to-show');
      ipcMain.emit('parlys:renderer-ready', { sender: ctx.win.webContents });
    },
  });
  vm.runInContext(code, context);
  return { ...context.api, ipcMain, buildWindow, windows,
    getMaxLoading: () => maxLoading, getSettings: () => settings };
}

test('cold launch observes paint events emitted before loadFile resolves', async () => {
  const h = harness();
  const start = performance.now();
  await h.createWindow();
  assert.ok(performance.now() - start < 300, 'lost paint events incurred the fallback delay');
  assert.equal(h.getCurrent().win.shown, true);
  assert.equal(h.ipcMain.listenerCount('parlys:renderer-ready'), 0);
});

test('three overlapping density requests are serialized and retain the last request', async () => {
  const h = harness();
  await Promise.all([h.swapDensity('compact'), h.swapDensity('comfortable'), h.swapDensity('compact')]);
  assert.equal(h.getMaxLoading(), 1);
  assert.equal(h.getCurrent().density, 'compact');
  assert.equal(h.windows.filter((ctx) => !ctx.win.destroyed).length, 1);
  assert.equal(h.ipcMain.listenerCount('parlys:renderer-ready'), 0);
});

test('closed windows immediately release first-paint listeners', async () => {
  const h = harness();
  const ctx = h.buildWindow('compact');
  const paint = h.waitForFirstPaint(ctx);
  ctx.win.destroy();
  await paint;
  assert.equal(h.ipcMain.listenerCount('parlys:renderer-ready'), 0);
  assert.equal(ctx.win.listenerCount('ready-to-show'), 0);
});

test('a forced GPU repair and a manual density switch preserve an active dictation through processing', async () => {
  for (const force of [true, false]) {
    const h = harness();
    await h.swapDensity('compact');
    const old = h.getCurrent();
    assert.ok(h.beginDictation(old.win.webContents));
    const operation = h.swapDensity(force ? 'compact' : 'comfortable', force);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.windows.length, 1);
    assert.equal(old.win.isDestroyed(), false);
    assert.equal(h.beginDictation(old.win.webContents), false);
    h.finishDictation(old);
    await operation;
    assert.equal(old.win.isDestroyed(), true);
    assert.equal(h.beginDictation(old.win.webContents), false);
    assert.ok(h.beginDictation(h.getCurrent().win.webContents));
  }
});

test('a capture started while the replacement loads still owns its renderer until transcription finishes', async () => {
  const h = harness();
  await h.createWindow();
  const old = h.getCurrent();
  const operation = h.swapDensity('compact');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.windows.length, 2);
  assert.ok(h.beginDictation(old.win.webContents));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.getCurrent(), old);
  assert.equal(old.win.isDestroyed(), false);
  h.finishDictation(old);
  await operation;
  assert.equal(old.win.isDestroyed(), true);
});

test('failed initial navigation cleans its window and first-paint listeners', async () => {
  const h = harness({ rejectLoad: true });
  await assert.rejects(h.createWindow(), /load failed/);
  assert.equal(h.getCurrent(), null);
  assert.equal(h.windows[0].win.destroyed, true);
  assert.equal(h.ipcMain.listenerCount('parlys:renderer-ready'), 0);
});

const securitySource = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/main/services/renderer-security.ts'), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
function security() {
  const context = vm.createContext({ exports: {}, URL,
    __dirname: path.join(__dirname, '../dist/main/services'), process: { env: {} },
    require: (name) => name === 'electron' ? { app: { isPackaged: false } } : require(name),
  });
  vm.runInContext(securitySource, context);
  return context.exports;
}

test('renderer trust is limited to the bundled document, including bootstrap hash', () => {
  const { isTrustedRendererUrl } = security();
  const { pathToFileURL } = require('node:url');
  const own = pathToFileURL(path.join(__dirname, '../dist/renderer/index.html')).href;
  assert.equal(isTrustedRendererUrl(`${own}#compact;theme=mono`), true);
  for (const url of ['file:///C:/Users/moi/Downloads/evil.html', 'file:///', 'devtools://devtools/', 'https://example.com', `${own}/other.html`]) {
    assert.equal(isTrustedRendererUrl(url), false, url);
  }
});

test('external launch rejects OS handlers, files, scripts and credentials', () => {
  const { isSafeExternalUrl } = security();
  for (const url of ['file:///C:/Windows/System32/calc.exe', 'ms-settings:', 'javascript:alert(1)', 'https://user:pass@example.com']) {
    assert.equal(isSafeExternalUrl(url), false, url);
  }
  assert.equal(isSafeExternalUrl('https://github.com/mobel8/parlys'), true);
});
