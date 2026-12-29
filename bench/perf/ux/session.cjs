// Shared conditions for both benchmarks. All processes and files are temporary.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { browserPath, copyVimium } = require('../../../scripts/lib/scratch.cjs');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function session({ observe, execute, current, sample = null, replay = null }) {
  const [, , repoArg, vimArg, corpusArg, outputArg, blockArg = '1', countArg = '4'] = process.argv;
  if (!outputArg) throw Error('DRIVER VIEWER VIMIUM FIXTURES RESULTS.jsonl [block] [trials]');
  const repo = fs.realpathSync(repoArg), vim = fs.realpathSync(vimArg), corpus = fs.realpathSync(replay?.corpus || corpusArg);
  const block = sample ? 1 : Number(blockArg), count = sample ? sample.length : Number(countArg);
  const live = sample && !replay;
  let docs = live ? [] : JSON.parse(fs.readFileSync(path.join(corpus, 'index.json')));
  if (replay) {
    docs = sample.map(({ paper }) => {
      const matches = docs.filter(doc => doc.name === paper);
      assert.equal(matches.length, 1, 'need one indexed PDF for ' + paper);
      return matches[0];
    });
  }
  for (const doc of docs) {
    doc.pdf = fs.readFileSync(path.join(corpus, doc.name + '.pdf'));
    assert.equal(createHash('sha256').update(doc.pdf).digest('hex'), doc.sha256);
  }
  const output = fs.openSync(outputArg, 'wx');
  const log = obj => fs.writeSync(output, JSON.stringify(obj) + '\n');
  const viewport = { width: 1352, height: 878 };
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pdfv-ux-'));
  const children = [];
  const origins = [];
  const delays = replay?.delays || { rtt: 60, mbps: 100 };
  let context, page;
  async function listen(server, host) {
    await new Promise((ok, fail) => server.once('error', fail).listen(0, host, ok));
    return server.address().port;
  }
  async function startDaemon() {
    const reserve = http.createServer();
    const port = await listen(reserve, '127.0.0.1');
    await new Promise(ok => reserve.close(ok));
    const logFd = fs.openSync(path.join(scratch, 'daemon.log'), 'w');
    const child = spawn('uv', ['run', '--frozen', '--python', '3.12', '--directory', path.join(repo, 'daemon'),
        'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', String(port), '--no-access-log'], {
      env: { ...process.env, PDF_VIEWER_CACHE_DIR: path.join(scratch, 'cache'),
        PDFV_STATE_DB: path.join(scratch, 'state.db') },
      detached: true, stdio: ['ignore', logFd, logFd],
    });
    children.push(child);
    fs.closeSync(logFd);
    for (let i = 0; i < 450; ++i) {
      if (child.exitCode !== null) break;
      const response = await fetch('http://127.0.0.1:' + port + '/healthz').catch(() => null);
      if (response?.ok) return { port, info: await response.json() };
      await pause(200);
    }
    throw Error('scratch daemon did not start');
  }
  async function origin(gated) {
    const events = [];
    const server = http.createServer(async (req, res) => {
      if (replay) return replay.serve(req, res, docs);
      const url = new URL(req.url, 'http://[::1]');
      const match = /^\/(\d+)\/([^/]+)\.pdf$/.exec(url.pathname);
      const doc = match && docs.find(d => d.name === match[2]);
      if (!doc) return res.writeHead(404).end();
      const signed = /\bsession=ok\b/.test(req.headers.cookie || '');
      events.push({ t: Date.now(), path: url.pathname, mode: req.headers['sec-fetch-mode'] || 'direct', signed });
      await pause(delays.rtt);
      if (res.destroyed) return;
      if (gated && !signed) return res.writeHead(403, { 'Content-Type': 'text/html' }).end('Sign in');
      const body = doc.pdf;
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': body.length,
        'Cache-Control': 'no-store', 'ETag': '"' + doc.sha256 + '"' });
      const size = 65536;
      for (let off = 0; off < body.length && !res.destroyed; off += size) {
        res.write(body.subarray(off, off + size));
        if (off + size < body.length) await pause(8 * size / (1000 * delays.mbps));
      }
      res.end();
    });
    const port = await listen(server, '::1');
    origins.push(server);
    return { url: 'http://[::1]:' + port, events, gated };
  }
  async function browser(port, publicOrigin) {
    const viewer = path.join(scratch, 'extension'), fork = path.join(scratch, 'vimium');
    const copy = { recursive: true, dereference: true, filter: p => !['.git','_metadata','node_modules'].includes(path.basename(p)) };
    fs.cpSync(path.join(repo, 'extension'), viewer, copy);
    copyVimium(fork, vim);
    for (const file of ['background.js','page.js','bridge.js']) {
      const name = path.join(viewer, file);
      fs.writeFileSync(name, fs.readFileSync(name, 'utf8').replace(/(127\.0\.0\.1|localhost):7435/g, '$1:' + port));
    }
    if (replay) replay.configure(viewer, publicOrigin.url);
    const executablePath = browserPath();
    const dirs = fork + ',' + viewer;
    context = await chromium.launchPersistentContext(path.join(scratch, 'profile'), {
      executablePath, headless: true, viewport, deviceScaleFactor: 2,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--disable-extensions-except=' + dirs, '--load-extension=' + dirs],
    });
    for (let t = 0; context.serviceWorkers().length < 2 && t < 100; ++t) await pause(100);
    const installed = await Promise.all(context.serviceWorkers().map(w => w.evaluate(async () => ({
      name: chrome.runtime.getManifest().name, version: chrome.runtime.getManifest().version,
      files: await chrome.extension.isAllowedFileSchemeAccess(),
    }))));
    assert.equal(installed.length, 2);
    assert(installed.every(i => i.files));
    await context.addInitScript(observe);
    page = await context.newPage();
    page.setDefaultTimeout(15000);
    for (const p of context.pages()) if (p !== page) await p.close().catch(() => {});
    await page.bringToFront();
    return { browser: context.browser().version(), installed };
  }

  try {
    const daemon = await startDaemon();
    const publicOrigin = live ? null : await origin(false), signedOrigin = sample ? null : await origin(true);
    const info = await browser(daemon.port, publicOrigin);
    if (signedOrigin) await context.addCookies([{ name: 'session', value:'ok', url: signedOrigin.url }]);
    log({ meta: { ...info, daemon:daemon.info, host:sample ? os.platform() : os.hostname(), chip:os.cpus()[0].model,
      system:os.release(), node:process.version, viewport, delays:live ? null : delays, block, count,
      driver:createHash('sha256').update(fs.readFileSync(require.main.filename)).digest('hex'),
      session:createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
      fixtures:docs.map(({pdf,...d}) => d) } });
    await execute({ page, context, scratch, docs, block, count, viewport, signedOrigin, publicOrigin, log, daemon });
  } catch (error) {
    const stage = current();
    console.error('failed:', stage, error);
    const snapshot = await page?.evaluate(() => ({
      url:location.href, ready:document.documentElement.dataset.readerText,
      title:document.title, last:document.getElementById('page-container')?.lastElementChild?.id,
      counter:document.getElementById('pdf2html-pageno-current')?.textContent,
      search:document.getElementById('pdf2html-search-count')?.textContent,
      focus:document.activeElement?.id, top:document.getElementById('page-container')?.scrollTop,
      view: [...document.elementsFromPoint(innerWidth/2, 100)].slice(0,6).map(el => el.id || el.className),
      zoom:document.getElementById('page-container')?.style.getPropertyValue('--pdf2html-zoom'),
      probe:window[Symbol.for('pdfv-trial')],
    })).catch(() => null);
    console.error(JSON.stringify(snapshot));
    log({ failed:stage, error:String(error), snapshot });
    const file = path.join(scratch, 'daemon.log');
    if (fs.existsSync(file)) console.error(fs.readFileSync(file, 'utf8').slice(-1500));
    process.exitCode = 1;
  } finally {
    if (context) await context.close().catch(() => {});
    for (const server of origins) { server.closeAllConnections(); server.close(); }
    for (const child of children) {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
        if (child.exitCode == null && !child.signalCode) {
          await Promise.race([new Promise(ok => child.once('exit',ok)),
            new Promise(ok => setTimeout(ok,1800).unref())]);
        }
        try { process.kill(-child.pid,'SIGKILL'); } catch { /* already gone */ }
      }
    }
    fs.closeSync(output);
    fs.rmSync(scratch, { recursive:true, force:true, maxRetries:6, retryDelay:100 });
  }
}

module.exports = { session, pause };
