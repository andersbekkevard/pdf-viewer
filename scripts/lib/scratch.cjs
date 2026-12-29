// What every browser check needs: the pinned browser, a scratch daemon, a copy
// of the extension that talks to it, and a copy of Vimium. Everything lives in
// a temporary directory; nothing reads the owner's daemon, cache or profile.
'use strict';

const { chromium } = require('playwright');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '../..');
const WEB_STORE_VIMIUM = 'dbepggeogbaibhgnhhndojpepiihcmeb';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// How long to wait before calling a step failed. A machine with more to do
// than it has cores is slow, not wrong; a step that works ends no later.
function patient(ms) {
  return ms * Math.min(6, Math.max(1, 2 * os.loadavg()[0] / os.cpus().length));
}

async function waitFor(fn, timeoutMs, stepMs = 100) {
  const end = Date.now() + patient(timeoutMs);
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(stepMs);
  }
  return null;
}

// Real path: macOS's /var is a symlink, and the daemon stores resolved paths.
function scratchDir(name) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pdfv-${name}-`));
}

// Chromium for Testing in the version package.json pins. Branded Chrome no
// longer honours --load-extension, and the headless shell runs no extensions.
function browserPath() {
  const file = process.env.PDFV_CHROMIUM || chromium.executablePath();
  if (!fs.existsSync(file)) throw new Error(`no browser at ${file}; run scripts/lib/playwright.sh`);
  return file;
}

function portFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(true));
  });
}
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

// `legacy` drops the PDF handler, as on a Chrome that has none. `rewrite`
// changes a file's text further (the arXiv origin of verify-extension).
function copyExtension(dir, port, { legacy = false, rewrite = (_file, text) => text } = {}) {
  // extension/assets is a symlink to the repo's assets/: copy what it names.
  fs.cpSync(path.join(REPO, 'extension'), dir, {
    recursive: true, dereference: true, filter: (src) => path.basename(src) !== '_metadata',
  });
  if (legacy) {
    const file = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete manifest.mime_types_handler;
    fs.writeFileSync(file, JSON.stringify(manifest));
  }
  const origins = /(127\.0\.0\.1|localhost):7435/g;
  for (const [file, count] of [['background.js', 2], ['bridge.js', 1], ['page.js', 1], ['arxiv.js', 0]]) {
    const target = path.join(dir, file);
    const text = fs.readFileSync(target, 'utf8');
    const found = (text.match(origins) || []).length;
    if (found !== count) throw new Error(`${file}: expected ${count} daemon origins, found ${found}`);
    fs.writeFileSync(target, rewrite(file, text.replace(origins, `$1:${port}`)));
  }
}

function findVimium() {
  if (process.env.PDFV_VIMIUM_DIR) return process.env.PDFV_VIMIUM_DIR;
  const fork = path.join(os.homedir(), 'repos/vimium');
  if (fs.existsSync(path.join(fork, 'manifest.json'))) return fork;
  const base = path.join(os.homedir(), 'Library/Application Support/Google/Chrome/Default/Extensions', WEB_STORE_VIMIUM);
  if (!fs.existsSync(base)) throw new Error(`Vimium not installed in the Chrome Default profile (${base}); set PDFV_VIMIUM_DIR`);
  const versions = fs.readdirSync(base).filter((d) => fs.existsSync(path.join(base, d, 'manifest.json')))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!versions.length) throw new Error(`no Vimium version under ${base}`);
  return path.join(base, versions[versions.length - 1]);
}

// Chromium refuses unpacked extensions with reserved `_` entries such as the
// Web Store's _metadata, and a whole extension when one command names a
// shortcut for other systems only. The source directory stays untouched.
function copyVimium(dst, src = findVimium()) {
  fs.cpSync(src, dst, { recursive: true,
    filter: (p) => !['_metadata', '.git', 'node_modules'].includes(path.basename(p)) });
  const file = path.join(dst, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const system = { darwin: 'mac', win32: 'windows' }[process.platform] || 'linux';
  for (const command of Object.values(manifest.commands || {})) {
    const keys = command.suggested_key;
    if (keys && !keys[system] && !keys.default) delete command.suggested_key;
  }
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  return manifest;
}

// A daemon with its own cache and state under `dir`. stop() ends its workers too.
async function startDaemon(dir, port, env = {}) {
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache, { recursive: true });
  const logPath = path.join(dir, 'daemon.log');
  // Before the wait below: a first installation takes longer than a start.
  execFileSync('uv', ['sync', '--quiet', '--python', '3.12', '--directory', path.join(REPO, 'daemon')]);
  const out = fs.openSync(logPath, 'a');
  const child = spawn('uv', ['run', '--no-sync', '--python', '3.12', '--directory', path.join(REPO, 'daemon'), 'uvicorn', 'main:app',
    '--host', '127.0.0.1', '--port', String(port), '--log-level', 'warning'], {
    // no_proxy: the daemon's own downloads reach a scratch origin directly.
    env: { ...process.env, PDF_VIEWER_CACHE_DIR: cache, PDFV_STATE_DB: path.join(dir, 'state.db'),
      PYTHONUNBUFFERED: '1', no_proxy: '*', NO_PROXY: '*', ...env },
    stdio: ['ignore', out, out],
    detached: true,
  });
  fs.closeSync(out);
  const signal = (name) => { try { process.kill(-child.pid, name); } catch { /* already gone */ } };
  const stop = async () => { signal('SIGTERM'); await sleep(300); signal('SIGKILL'); };
  // A check that is interrupted must not leave a daemon and its workers.
  const abandon = () => signal('SIGKILL');
  process.once('exit', abandon);
  child.once('exit', () => process.removeListener('exit', abandon));
  const url = `http://127.0.0.1:${port}`;
  const health = await waitFor(async () => {
    if (child.exitCode !== null) return { exited: child.exitCode };
    const answer = await fetch(url + '/healthz', { signal: AbortSignal.timeout(5000) }).catch(() => null);
    return answer && answer.ok ? answer.json() : null;
  }, 60000, 200);
  if (!health || health.cache_dir !== cache || health.engine !== 'reader') {
    await stop();
    throw new Error(`scratch daemon did not come up as expected: ${JSON.stringify(health)}\n`
      + fs.readFileSync(logPath, 'utf8').slice(-1500));
  }
  return { child, cache, logPath, url, port, stop };
}

// A browser with unpacked extensions. Chromium drops an extension it cannot
// load without a word, so ask it for the reason instead of timing out.
async function launchWithExtensions(profile, dirs, options = {}) {
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: browserPath(), headless: !process.env.PDFV_HEADED,
    ignoreDefaultArgs: ['--disable-extensions'], ...options,
    args: [`--disable-extensions-except=${dirs.join(',')}`, `--load-extension=${dirs.join(',')}`,
      '--enable-unsafe-extension-debugging', ...(options.args || [])],
  });
  context.setDefaultTimeout(patient(30000));
  const workers = [];
  for (const dir of dirs) {
    const { name, background } = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const mine = async () => {
      for (const worker of context.serviceWorkers()) {
        if (new URL(worker.url()).pathname !== '/' + background.service_worker) continue;
        if (await worker.evaluate(() => chrome.runtime.getManifest().name).catch(() => null) === name) return worker;
      }
      return null;
    };
    const worker = await waitFor(mine, 20000);
    if (!worker) {
      const cdp = await context.browser().newBrowserCDPSession();
      const reason = await cdp.send('Extensions.loadUnpacked', { path: dir }).then(() => 'its worker never started', (e) => e.message);
      await context.close();
      throw new Error(`${name} did not load: ${reason}`);
    }
    workers.push(worker);
  }
  return { context, workers };
}

// Runs in the page (addInitScript): scroll by what `left()` still misses until
// that is nothing for a few frames. The overlay may be gliding to a caret that
// has just moved, and a jump during a glide ends elsewhere.
async function scrollUntilStill(root, left) {
  for (let still = 0, tries = 0; still < 5 && tries < 60; tries++) {
    const delta = left();
    still = Math.abs(delta) < 1 ? still + 1 : 0;
    if (!still) root.scrollTo({ top: root.scrollTop + delta, behavior: 'instant' });
    await new Promise((done) => requestAnimationFrame(done));
  }
}

module.exports = { REPO, sleep, patient, waitFor, scratchDir, browserPath, portFree, freePort,
  copyExtension, copyVimium, startDaemon, launchWithExtensions, scrollUntilStill };
