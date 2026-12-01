const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');

function fixture(t, { running = false, failAdoption = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parlys-update-test-'));
  const stage = path.join(root, '_audit/stage');
  const modules = path.join(root, 'node_modules');
  const incoming = path.join(stage, 'node_modules');
  const runtime = path.join(incoming, 'electron/dist');
  fs.mkdirSync(runtime, { recursive: true });
  fs.mkdirSync(modules);
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{}');
  fs.writeFileSync(path.join(modules, 'old.txt'), 'old installation');
  fs.writeFileSync(path.join(runtime, 'version'), '43.8.3');
  fs.writeFileSync(path.join(runtime, 'electron.exe'), 'fixture, not executable');
  const interceptedFs = { ...fs, renameSync: (from, to) => {
    if (failAdoption && from === incoming) throw new Error('simulated rename failure');
    fs.renameSync(from, to);
  } };
  const context = vm.createContext({ __dirname: path.join(root, 'scripts'),
    console: { log() {}, error() {} }, module: {}, setTimeout,
    process: { platform: 'win32', argv: [], env: {} },
    require: (name) => {
      if (name === 'node:fs') return interceptedFs;
      if (name === 'node:child_process') return { execFileSync: () => JSON.stringify(running
        ? [{ ProcessId: 42, ExecutablePath: path.join(modules, 'electron/dist/electron.exe') }] : []) };
      return require(name);
    },
  });
  const source = fs.readFileSync(path.join(__dirname, 'update-runtime.cjs'), 'utf8');
  vm.runInContext(`${source}\nglobalThis.helpers = { apply, lockHash, packageHash, runtimeHashes };`, context);
  const helpers = context.helpers;
  const record = { stage, electron: '43.8.3', lockHash: helpers.lockHash(),
    packageHash: helpers.packageHash(), runtimeHashes: helpers.runtimeHashes(runtime) };
  fs.writeFileSync(path.join(root, '_audit/runtime-update-pending.json'), JSON.stringify(record));
  t.after(() => {
    const target = fs.realpathSync(root);
    assert.equal(path.dirname(target).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(target).startsWith('parlys-update-test-'));
    fs.rmSync(target, { recursive: true, force: true });
  });
  return { root, stage, runtime, modules, ...helpers };
}

test('runtime adoption refuses while this installation is in use', async (t) => {
  const f = fixture(t, { running: true });
  await assert.rejects(f.apply(false), /still using this runtime/);
  assert.equal(fs.readFileSync(path.join(f.modules, 'old.txt'), 'utf8'), 'old installation');
});

test('runtime adoption rejects changed project manifests and altered runtime bytes', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'package.json'), '{"changed":true}');
  await assert.rejects(f.apply(false), /project manifest/);
  fs.writeFileSync(path.join(f.root, 'package.json'), '{}');
  fs.writeFileSync(path.join(f.runtime, 'electron.exe'), 'changed');
  await assert.rejects(f.apply(false), /integrity/);
  assert.equal(fs.existsSync(path.join(f.modules, 'old.txt')), true);
});

test('runtime adoption retains the old installation and installs prepared bytes', async (t) => {
  const f = fixture(t);
  await f.apply(false);
  assert.equal(fs.readFileSync(path.join(f.modules, 'electron/dist/version'), 'utf8'), '43.8.3');
  const backup = fs.readdirSync(path.join(f.root, '_audit')).find((name) => name.startsWith('node_modules-before-'));
  assert.equal(fs.readFileSync(path.join(f.root, '_audit', backup, 'old.txt'), 'utf8'), 'old installation');
  assert.equal(fs.existsSync(path.join(f.stage, 'applied.json')), true);
});

test('runtime adoption rolls back if the incoming directory cannot be installed', async (t) => {
  const f = fixture(t, { failAdoption: true });
  await assert.rejects(f.apply(false), /simulated rename failure/);
  assert.equal(fs.readFileSync(path.join(f.modules, 'old.txt'), 'utf8'), 'old installation');
});
