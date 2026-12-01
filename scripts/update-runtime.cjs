// Prepare a complete installation beside the running app, then adopt it only
// after every process using the current node_modules directory has exited.
// No user process is stopped. The old installation is retained for rollback.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

const root = fs.realpathSync(path.join(__dirname, '..'));
const audit = path.join(root, '_audit');
const pendingFile = path.join(audit, 'runtime-update-pending.json');
const modules = path.join(root, 'node_modules');
const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const lockHash = () => digest(path.join(root, 'package-lock.json'));
const packageHash = () => digest(path.join(root, 'package.json'));

function withinAudit(value) {
  const resolved = fs.realpathSync(value);
  if (!resolved.startsWith(fs.realpathSync(audit) + path.sep)) throw new Error('Update path is outside the project audit directory');
  return resolved;
}

function runtimeHashes(directory) {
  const hashes = {};
  function visit(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Unexpected runtime link: ${file}`);
      if (entry.isDirectory()) visit(file);
      else hashes[path.relative(directory, file)] = digest(file);
    }
  }
  visit(directory);
  return hashes;
}

async function runNode(args) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, windowsHide: true, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`Preparation failed (${code}); the active installation is unchanged`)));
  });
}

async function prepare() {
  fs.mkdirSync(audit, { recursive: true });
  const hash = lockHash();
  const manifestHash = packageHash();
  const resume = process.argv.indexOf('--stage');
  const stage = resume >= 0 ? withinAudit(process.argv[resume + 1]) : fs.mkdtempSync(path.join(audit, 'runtime-update-'));
  if (resume >= 0 && digest(path.join(stage, 'package-lock.json')) !== hash) throw new Error('Staged dependencies do not match the current lockfile');
  for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(root, file), path.join(stage, file));
  // Resolve npm beside Node; launching npm.cmd directly fails on Windows.
  const npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  if (!fs.existsSync(npmCli)) throw new Error('npm CLI not found; run this helper through npm run runtime:prepare');
  if (resume < 0) await runNode([npmCli, 'ci', '--prefix', stage, '--no-audit', '--no-fund']);
  // Electron 42+ downloads its executable on first use, not in postinstall.
  // Provision it now so the usual direct electron.exe shortcut works offline.
  await runNode([path.join(stage, 'node_modules/electron/install.js')]);
  if (lockHash() !== hash || packageHash() !== manifestHash) throw new Error('The project manifest changed during preparation; prepare again');
  const runtime = path.join(stage, 'node_modules/electron/dist');
  const expected = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages['node_modules/electron'].version;
  const version = fs.readFileSync(path.join(runtime, 'version'), 'utf8').trim().replace(/^v/, '');
  if (version !== expected) throw new Error(`Unexpected staged Electron version: ${version}`);
  const record = { stage, lockHash: hash, packageHash: manifestHash, electron: version, runtimeHashes: runtimeHashes(runtime) };
  fs.writeFileSync(pendingFile, JSON.stringify(record, null, 2));
  console.log(`Prepared Electron ${version} and locked dependencies in ${stage}`);
  console.log('Run npm run runtime:apply after exiting Parlys normally, or add -- --wait to wait for its exit.');
}

function activeProcesses() {
  if (process.platform !== 'win32') throw new Error('Automatic adoption currently supports Windows only');
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | Select-Object ProcessId,ExecutablePath | ConvertTo-Json -Compress"],
  { windowsHide: true, encoding: 'utf8' }).trim();
  const list = output ? JSON.parse(output) : [];
  return (Array.isArray(list) ? list : [list]).filter((item) => {
    // If Windows denies the image path, do not assume the process is unrelated.
    if (!item.ExecutablePath) return true;
    return path.resolve(item.ExecutablePath).toLowerCase().startsWith(modules.toLowerCase() + path.sep);
  });
}

async function apply(wait) {
  const record = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
  const stage = withinAudit(record.stage);
  if (record.lockHash !== lockHash() || record.packageHash !== packageHash()) throw new Error('Prepared dependencies no longer match the project manifest; prepare again');
  const incoming = withinAudit(path.join(stage, 'node_modules'));
  const runtime = path.join(incoming, 'electron/dist');
  if (JSON.stringify(runtimeHashes(runtime)) !== JSON.stringify(record.runtimeHashes)) throw new Error('Staged runtime integrity check failed');
  let announced = false;
  while (activeProcesses().length) {
    if (!wait) throw new Error('Parlys is still using this runtime. Exit it from the tray and rerun, or use --wait. No process was stopped.');
    if (!announced) console.log('Waiting for Parlys to exit normally; the current session remains running.');
    announced = true;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  if (record.lockHash !== lockHash() || record.packageHash !== packageHash()) throw new Error('The project manifest changed while waiting; prepare again');
  if (fs.realpathSync(modules).toLowerCase() !== modules.toLowerCase()) throw new Error('Refusing to move a linked node_modules directory');
  const backup = path.join(audit, `node_modules-before-${Date.now()}`);
  // Both absolute destinations are checked inside this workspace. Recheck
  // immediately before adoption, and retain the old directory for rollback.
  if (activeProcesses().length) throw new Error('Parlys restarted before adoption; try again after it exits');
  fs.renameSync(modules, backup);
  try { fs.renameSync(incoming, modules); }
  catch (error) { fs.renameSync(backup, modules); throw error; }
  fs.renameSync(pendingFile, path.join(stage, 'applied.json'));
  console.log(`Electron ${record.electron} is installed. Previous dependencies retained at ${backup}`);
  console.log('Start Parlys with its usual shortcut.');
}

const mode = process.argv[2];
if (require.main === module) {
  if (mode === '--prepare') prepare().catch((error) => { console.error(error.message); process.exitCode = 1; });
  else if (mode === '--apply') apply(process.argv.includes('--wait')).catch((error) => { console.error(error.message); process.exitCode = 1; });
  else { console.error('Usage: node scripts/update-runtime.cjs --prepare | --apply [--wait]'); process.exitCode = 1; }
}
