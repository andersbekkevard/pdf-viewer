#!/usr/bin/env node
/*
 * verify-extension.cjs — end-to-end check that every PDF the browser opens
 * is read in the reader at its own address (docs/in-place.md): the unpacked
 * extension, a scratch daemon and a local web origin, driven through headless
 * Chromium for Testing.
 *
 * Self-contained: a temp copy of extension/ points at the scratch daemon
 * (port 7450), which uses a temp cache and state db; the origin listens on
 * [::1]:7451, because the extension's static rule excludes localhost and
 * 127.0.0.1. Nothing touches ~/.cache/pdf_viewer or the daemons on 7435–7437.
 *
 * Usage: scripts/verify-extension.sh
 *   PDFV_VERIFY_SHOT=<png>   screenshot of the first in-place page
 *   PDFV_CHROMIUM=<binary>   browser to drive
 *   PDFV_VERIFY_PORT=<port>  scratch daemon port (origin: port + 1000)
 *   PDFV_VERIFY_RTT_MS, PDFV_VERIFY_MBPS   origin network shape (60, 100)
 *   PDFV_VERIFY_TARGET_MS    bound on a known-host gated open (1000)
 *   PDFV_VERIFY_DEBUG=1      print the service worker's console
 *   --cold-reader <dir>   measure unseen text PDFs, each through first page and full text
 *   --again                only the checks of documents opened again (expired links, two tabs, restarts)
 *   --startup              measure first paint instead of running regressions
 *   --opener               only check what the page that opened a PDF can reach
 *   PDFV_STARTUP_LOAD      number of background CPU burners (default 0)
 *   PDFV_VERIFY_KEEP=1       keep the scratch directory
 */
'use strict';

const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
// PDFV_VERIFY_PORT moves the scratch daemon, and the origin to that port
// + 1000, so parallel runs in sibling checkouts do not collide. The origin
// never shares the daemon's port number: Chromium resolves `localhost` to
// [::1] first, so an origin there would answer the viewer's requests.
const DAEMON_PORT = Number(process.env.PDFV_VERIFY_PORT || 7450);
const ORIGIN_PORT = Number(process.env.PDFV_VERIFY_ORIGIN_PORT
  || (process.env.PDFV_VERIFY_PORT ? DAEMON_PORT + 1000 : 7451));
const DAEMON = `http://127.0.0.1:${DAEMON_PORT}`;
const VIEWER = `http://localhost:${DAEMON_PORT}`;
const ORIGIN = `http://[::1]:${ORIGIN_PORT}`;
const PDF = fs.readFileSync(path.join(REPO, 'test/fixtures/basic_text.pdf'));

// A 2 MB PDF for the gated document, so the timings include a realistic
// transfer: ten text pages sharing one uncompressed noise image.
function makePdf(pages = 10, imageBytes = 2 * 1024 * 1024, gap = 0, beforeImage = 0, mixed = false, afterPages = 0,
  distantOutline = false) {
  const width = 1024;
  const height = Math.ceil(imageBytes / (width * 3));
  const image = require('crypto').randomBytes(width * height * 3);
  const objects = [];
  const add = (body) => { objects.push(body); return objects.length; };
  const catalog = add(null);
  const tree = add(null);
  const font = add(Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'));
  const pad = size => add(Buffer.concat([Buffer.from('<< /Length ' + size + ' >>\nstream\n'),
    Buffer.alloc(size, 65), Buffer.from('\nendstream')]));
  if (beforeImage) pad(beforeImage);
  const img = add(Buffer.concat([
    Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${image.length} >>\nstream\n`),
    image, Buffer.from('\nendstream')]));
  const kids = [];
  let outline = '', first, last, root;
  if (distantOutline) {
    root = add(null);
    pad(gap / 2);
    first = add(null);
    last = add(null);
    pad(gap / 2);
    outline = ' /Outlines ' + root + ' 0 R';
  } else if (gap) pad(gap);
  const links = gap ? '/Annots [<< /Type /Annot /Subtype /Link /Rect [70 710 230 750] '
    + '/A << /S /URI /URI (https://example.org/) >> >>] ' : '';
  for (let n = 1; n <= pages; n++) {
    const content = `q 400 0 0 300 106 380 cm /Im1 Do Q BT /F1 24 Tf 72 720 Td (Gated notes page ${n}) Tj ET`;
    const stream = add(Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`));
    const size = mixed && n === 2 ? '740 1000' : '612 792';
    kids.push(add(Buffer.from(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${size}] `
      + links + `/Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${img} 0 R >> >> /Contents ${stream} 0 R >>`)));
  }
  if (afterPages) pad(afterPages);
  objects[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${tree} 0 R${outline} >>`);
  if (distantOutline) {
    objects[root - 1] = Buffer.from(`<< /Type /Outlines /Count 2 /First ${first} 0 R /Last ${last} 0 R >>`);
    objects[first - 1] = Buffer.from(`<< /Title (Introduction) /Parent ${root} 0 R /Next ${last} 0 R /Dest [${kids[0]} 0 R /Fit] >>`);
    objects[last - 1] = Buffer.from(`<< /Title (Appendix) /Parent ${root} 0 R /Prev ${first} 0 R /Dest [${kids[2]} 0 R /Fit] >>`);
  }
  objects[tree - 1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${pages} >>`);
  const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets = [];
  let length = parts[0].length;
  objects.forEach((body, i) => {
    offsets.push(length);
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
    parts.push(chunk);
    length += chunk.length;
  });
  const xref = ['xref', `0 ${objects.length + 1}`, '0000000000 65535 f ',
    ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n `)].join('\n');
  parts.push(Buffer.from(`${xref}\ntrailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${length}\n%%EOF\n`));
  return Buffer.concat(parts);
}
const GATED_PDF = makePdf();
const CHANGED_PDF = makePdf(8, 200 * 1024);
// PDFV_VERIFY_BIG_MB=<n> adds an unpaced gated PDF of that size, to check the
// extension's upload of a large body.
const BIG_MB = Number(process.env.PDFV_VERIFY_BIG_MB || 0);
const BIG_PDF = BIG_MB ? makePdf(2, BIG_MB * 1024 * 1024) : null;
// The daemon's relay gives up after about 20 s of silence; allow a margin.
const RELAY_BOUND_MS = 25000;
// Navigation start → first page raster for a gated PDF on a known host.
const TARGET_MS = Number(process.env.PDFV_VERIFY_TARGET_MS || 1000);

const results = [];
function check(name, ok, detail = '') {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}
function skip(name, why) {
  console.log(`SKIP ${name} — ${why}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs, stepMs = 100) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(stepMs);
  }
  return null;
}

function findChromium() {
  if (process.env.PDFV_CHROMIUM) return process.env.PDFV_CHROMIUM;
  // Chromium for Testing still honours --load-extension; branded Chrome no
  // longer does, and the headless shell cannot run extensions at all.
  const cache = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  const dirs = fs.existsSync(cache)
    ? fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    : [];
  for (const dir of dirs) {
    for (const rel of [
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-linux/chrome',
    ]) {
      const candidate = path.join(cache, dir, rel);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  throw new Error('no Chromium for Testing under ~/Library/Caches/ms-playwright; set PDFV_CHROMIUM');
}

function portFree(port, host) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(true));
  });
}

function copyExtension(dir) {
  // extension/assets is a symlink to the repo's assets/: copy what it names.
  fs.cpSync(path.join(REPO, 'extension'), dir, {
    recursive: true,
    dereference: true,
    filter: (src) => !src.includes(`${path.sep}_metadata`),
  });
  if (process.argv.includes('--legacy')) {
    const file = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file));
    delete manifest.mime_types_handler;
    fs.writeFileSync(file, JSON.stringify(manifest));
  }
  for (const [file, count] of [['background.js', 2], ['bridge.js', 1], ['page.js', 1], ['arxiv.js', 0]]) {
    const target = path.join(dir, file);
    const text = fs.readFileSync(target, 'utf8');
    const patched = text.replace(/(127\.0\.0\.1|localhost):7435/g, `$1:${DAEMON_PORT}`);
    const replaced = (text.match(/(127\.0\.0\.1|localhost):7435/g) || []).length;
    if (replaced !== count) throw new Error(`${file}: expected ${count} daemon origins, found ${replaced}`);
    fs.writeFileSync(target, patched.replace("'https://arxiv.org/pdf/'", "'" + ORIGIN + "/pdf/'"));
  }
}

// Network shape of the scratch origin: every response waits one round trip,
// and PDF bodies are paced to a bandwidth, so timings resemble a real host
// rather than loopback. PDFV_VERIFY_RTT_MS=0 PDFV_VERIFY_MBPS=0 turns it off.
const RTT_MS = Number(process.env.PDFV_VERIFY_RTT_MS ?? 60);
const MBPS = Number(process.env.PDFV_VERIFY_MBPS ?? 100);

function sendPaced(res, body, mbps = MBPS) {
  if (!mbps) { res.end(body); return; }
  const chunk = 64 * 1024;
  const msPerChunk = (chunk * 8) / (mbps * 1000);
  let offset = 0;
  const next = () => {
    if (offset >= body.length) { res.end(); return; }
    res.write(body.subarray(offset, offset + chunk));
    offset += chunk;
    setTimeout(next, msPerChunk);
  };
  next();
}

// The web origin: an open PDF, PDFs behind a session cookie (signed out, the
// host redirects to a sign-in page, as an SSO host does), a gated URL that
// answers HTML even when signed in, an ordinary HTML page on the gated host,
// and the login and logout that set and clear the cookie.
const flaky = { down: false };
// The host has a newer version than Chrome, and how long it takes to say so.
const turned = { now: false, delay: 0 };
// Hold the body of the original response until the test has interacted
// with the reader. The supplementary section is served independently.
const papers = new Map();
function servePaper(record, req, res, versioned) {
  const { pdf, name, mode } = record;
  const headers = {
    'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes',
    'Content-Disposition': 'inline; filename="' + name + (versioned && mode === 'revision' ? 'v2' : 'v1') + '.pdf"',
    'Last-Modified': 'Tue, 18 Feb 2025 12:00:00 GMT', ETag: '"original"',
  };
  if (mode === 'blocks') headers.ETag = '"sha256:' + (versioned ? 'a' : 'b').repeat(64) + '"';
  if (versioned) {
    record.requests.push(req.headers);
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!range || +range[2] >= pdf.length || +range[1] > +range[2]) return res.writeHead(416).end();
    const start = +range[1], end = +range[2];
    const cover = mode.startsWith('cover-') && start < 4 * 1024 * 1024;
    if (cover && mode !== 'cover-race') {
      // Hold back the rest until the joined prefix is visible. A refusal
      // has to recover from the original without asking a second time.
      record.extend(mode === 'cover-refused' ? end + 1 : start);
      if (mode === 'cover-refused') return res.writeHead(416).end();
    }
    if ((mode === 'race' && record.requests.length === 2) || (cover && mode === 'cover-race')) {
      // Hold the requested section open while the original passes its end.
      res.once('close', () => { record.canceled = true; });
      record.pending = res;
      if (cover) record.extend(end + 1);
      return;
    }
    if (mode === 'tag') headers.ETag = '"replacement"';
    if (mode === 'date' || mode === 'blocks') {
      headers['Last-Modified'] = 'Wed, 19 Feb 2025 12:00:00 GMT';
      if (mode === 'blocks' && req.headers['if-unmodified-since']) return res.writeHead(412).end();
    }
    res.writeHead(206, { ...headers, 'Content-Length': end - start + 1,
      'Content-Range': 'bytes ' + (start + Number(mode === 'bounds')) + '-' + end + '/' + pdf.length });
    if (mode === 'changed' || (cover && mode === 'cover-changed')) {
      // A server can report matching headers but return different bytes.
      // Change only padding so that the early raster is still renderable.
      const wrong = Buffer.from(pdf.subarray(start, end + 1));
      wrong[cover ? wrong.length - 5 : 12] ^= 1;
      return res.end(wrong);
    }
    return res.end(pdf.subarray(start, end + 1));
  }
  res.writeHead(200, { ...headers, 'Content-Length': pdf.length });
  if ((mode === 'changed' || mode === 'cover-changed') && record.release) {
    record.reloaded = true;
    return res.end(pdf);
  }
  const limit = mode === 'narrow' ? 32 * 1024 : mode === 'prefix' ? 5 * 1024 * 1024
    : mode === 'normal' ? 128 * 1024 : 1536 * 1024;
  res.write(pdf.subarray(0, limit));
  let sent = limit;
  record.extend = end => {
    res.write(pdf.subarray(sent, end));
    sent = end;
  };
  record.release = () => res.end(pdf.subarray(sent));
}

function startOrigin(log, port = ORIGIN_PORT) {
  let oneShot = false, revision = 0;
  const cacheOpens = new Map();
  const server = http.createServer((req, res) => {
    const signedIn = /(?:^|;\s*)session=ok(?:;|$)/.test(req.headers.cookie || '');
    const url = new URL(req.url, ORIGIN);
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    log.push({ t: Date.now(), path: url.pathname, signedIn, conditional: req.headers['if-none-match'] || '', mode: req.headers['sec-fetch-mode'] || '' });
    setTimeout(() => {
      const paper = url.pathname.match(/^\/pdf\/(\d{4}\.\d{5})(v1)?$/);
      if (paper && papers.has(paper[1])) return servePaper(papers.get(paper[1]), req, res, paper[2]);
      if (url.pathname === '/gated/doc.pdf' && signedIn && req.headers['if-none-match'] === '"gated-v1"') {
        res.writeHead(304, { ETag: '"gated-v1"' });
        res.end();
        return;
      }
      if (url.pathname === '/gated/single-use' && signedIn) {
        if (oneShot) return res.writeHead(410).end();
        oneShot = true;
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Security-Policy': "default-src 'none'",
          'Cache-Control': 'no-store', 'Content-Disposition': 'inline; filename="One Use.pdf"' });
        sendPaced(res, PDF); // no length header
      } else if (url.pathname === '/gated/revision.pdf' && signedIn) {
        const body = revision++ === 0 ? GATED_PDF : PDF;
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': body.length,
          'Cache-Control': 'no-store', 'ETag': '"revision-' + revision + '"' });
        sendPaced(res, body);
      } else if (['/open/daily.pdf', '/open/validate.pdf'].includes(url.pathname)) {
        const n = (cacheOpens.get(url.pathname) || 0) + 1;
        cacheOpens.set(url.pathname, n);
        const policy = url.pathname.endsWith('daily.pdf') ? 'private, max-age=86400' : 'private, no-cache';
        const headers = { 'Cache-Control': policy, ETag: n <= 2 ? '"original"' : '"changed"',
          'Content-Security-Policy': "default-src 'none'" };
        if (n === 2 && req.headers['if-none-match'] === headers.ETag) {
          res.writeHead(304, headers).end();
          return;
        }
        const body = n <= 2 ? GATED_PDF : PDF;
        res.writeHead(200, { ...headers, 'Content-Type': 'application/pdf', 'Content-Length': body.length });
        sendPaced(res, body);
      } else if (/^\/open\/turned-\d\.pdf$/.test(url.pathname)) {
        // Chrome keeps this one for a day. The host's own copy can change.
        const body = turned.now ? CHANGED_PDF : GATED_PDF;
        const headers = { 'Cache-Control': 'private, max-age=86400', ETag: turned.now ? '"new"' : '"old"',
          'Content-Type': 'application/pdf', 'Content-Length': body.length };
        setTimeout(() => { res.writeHead(200, headers); sendPaced(res, body); },
          req.headers['sec-fetch-mode'] === 'same-origin' ? turned.delay : 0);
      } else if (url.pathname === '/open/slow.html') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<!doctype html><title>Slow</title><p>Slow page</p>');
        }, 1500);
      } else if (url.pathname === '/open/marked.html') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Server-Timing': 'pdfv' });
        res.end('<!doctype html><title>Not a PDF</title><p>Ordinary document</p>');
      } else if (url.pathname === '/open/paper/2401.00001v2') {
        // A PDF whose URL does not say so (arXiv-style): only the type does.
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': PDF.length });
        sendPaced(res, PDF);
      } else if (/^\/startup\/public-\d+\.pdf$/.test(url.pathname)) {
        const body = Number(url.pathname.match(/(\d+)\.pdf$/)[1]) % 2 === 0 ? PDF : GATED_PDF;
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': body.length });
        sendPaced(res, body);
      } else if (url.pathname === '/open/download/7') {
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': PDF.length,
          'Content-Disposition': 'attachment; filename="export.pdf"' });
        sendPaced(res, PDF);
      } else if (url.pathname === '/open/flaky.pdf' && flaky.down) {
        // A host that has gone away: the connection drops.
        req.socket.destroy();
      } else if (url.pathname.startsWith('/again/')) {
        (again.get(url.pathname) || ((_req, answer) => answer.writeHead(404).end()))(req, res, url);
      } else if (url.pathname === '/open/doc.pdf' || url.pathname === '/open/flaky.pdf'
          || (url.pathname === '/open/quote.pdf' && url.search === '?id=42')) {
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': PDF.length });
        sendPaced(res, PDF);
      } else if (url.pathname === '/gated/first-party.pdf' && signedIn
          && !['navigate', 'same-origin'].includes(req.headers['sec-fetch-mode'])) {
        // A signed-in host that never sends headers to an extension fetch.
        return;
      } else if (url.pathname === '/gated/stalled.pdf' && signedIn
          && req.headers['sec-fetch-mode'] === 'same-origin') {
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': GATED_PDF.length });
        res.write(GATED_PDF.subarray(0, 16));
      } else if (url.pathname === '/gated/html.pdf' && signedIn) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><title>Unavailable</title>This document is not available');
      } else if (url.pathname === '/gated/big.pdf' && signedIn && BIG_PDF) {
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': BIG_PDF.length });
        res.end(BIG_PDF);
      } else if (/^\/gated\/[\w-]+\.pdf$/.test(url.pathname) && signedIn) {
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Length': GATED_PDF.length,
          'Content-Disposition': 'inline; filename="Gated Notes.pdf"',
          'ETag': '"gated-v1"',
        });
        // slow.pdf takes about 3 s, longer than the daemon holds a navigation.
        sendPaced(res, GATED_PDF, url.pathname === '/gated/slow.pdf' ? 5 : MBPS);
      } else if (url.pathname.startsWith('/gated/') && url.pathname.endsWith('.pdf')) {
        res.writeHead(302, { Location: `/sso?next=${encodeURIComponent(url.pathname + url.search)}` });
        res.end();
      } else if (url.pathname === '/gated/notes.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><title>Notes</title>course notes page');
      } else if (url.pathname === '/sso') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><title>Sign in</title><form>Sign in to continue</form>');
      } else if (url.pathname === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'session=ok; Path=/; HttpOnly' });
        res.end('<!doctype html><title>Signed in</title>signed in');
      } else if (url.pathname === '/logout') {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'session=; Path=/; Max-Age=0' });
        res.end('<!doctype html><title>Signed out</title>signed out');
      } else {
        res.writeHead(404);
        res.end();
      }
    }, RTT_MS);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '::1', () => resolve(server));
  });
}

async function startDaemon(tmp) {
  const cache = path.join(tmp, 'cache');
  fs.mkdirSync(cache, { recursive: true });
  const logPath = path.join(tmp, 'daemon.log');
  const out = fs.openSync(logPath, 'a');
  const child = spawn('uv', ['run', '--directory', path.join(REPO, 'daemon'), 'uvicorn', 'main:app',
    '--host', '127.0.0.1', '--port', String(DAEMON_PORT), '--log-level', 'warning'], {
    env: {
      ...process.env,
      PDF_VIEWER_CACHE_DIR: cache,
      PDFV_STATE_DB: path.join(tmp, 'state.db'),
      PYTHONUNBUFFERED: '1',
      // The daemon's own download must reach [::1] directly.
      no_proxy: '*',
      NO_PROXY: '*',
    },
    stdio: ['ignore', out, out],
    detached: true,
  });
  const health = await waitFor(async () => {
    try {
      const resp = await fetch(`${DAEMON}/healthz`);
      return resp.ok ? await resp.json() : null;
    } catch (_) {
      return null;
    }
  }, 30000, 200);
  if (!health || health.cache_dir !== cache || health.engine !== 'reader') {
    throw new Error(`scratch daemon did not come up as expected: ${JSON.stringify(health)}; log ${logPath}`);
  }
  return { child, cache, logPath };
}

async function launch(profile, extensionDir, executablePath) {
  const context = await chromium.launchPersistentContext(profile, {
    executablePath,
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
  });
  const worker = context.serviceWorkers()[0]
    || await context.waitForEvent('serviceworker', { timeout: 15000 });
  if (process.env.PDFV_VERIFY_DEBUG) {
    worker.on('console', (msg) => console.log(`  [worker ${Date.now() % 100000}] ${msg.text()}`));
  }
  return { context, worker };
}

function dynamicRules(worker) {
  return worker.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
}

// Commits of the main frame, so a check can tell a direct reader open from a
// detour through the native viewer. The page script's own `#page=<n>`
// fragment and place (history.replaceState) are the same document, not another
// commit, also for the document already open: it counts once it is requested again.
function trackCommits(page) {
  const commits = [];
  commits.times = [];
  let open = page.url().split('#')[0];
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.url().split('#')[0] === open) open = null;
  });
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    const url = frame.url(), last = commits[commits.length - 1];
    if (url.split('#')[0] === open) return;
    open = null;
    if (last && last.split('#')[0] === url.split('#')[0]) return;
    commits.push(url); commits.times.push(Date.now());
  });
  return commits;
}

const isNative = (url) => url.includes('_pdfvw=passthrough');

// Chrome's own viewer, with or without the marker.
function shownNatively(page) {
  return page.evaluate(() => document.contentType === 'application/pdf').catch(() => false);
}

// The hash of the reader built in this page, or null: the shell's <meta>.
function readerHash(page) {
  return page.evaluate(() => {
    const meta = document.querySelector('meta[name="pdf2html-hash"]');
    return meta && document.querySelector('.pf') ? meta.content : null;
  }).catch(() => null);
}

async function gotoLoose(page, url) {
  // A navigation the extension redirects, or that a navigate signal replaces
  // a moment later, can abort Playwright's own wait; the URL checks follow.
  try {
    await page.goto(url, { waitUntil: 'commit', timeout: 15000 });
  } catch (error) {
    // A dead daemon's refused connection is what the daemon-down checks
    // provoke; the extension puts the tab back afterwards.
    if (!/ERR_ABORTED|ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|ERR_HTTP_RESPONSE_CODE_FAILURE|interrupted|frame was detached/i.test(error.message)) throw error;
  }
}

async function readerReady(page, timeoutMs = 15000, stepMs = 200) {
  return waitFor(() => page.evaluate(() => {
    const pages = document.querySelectorAll('.pf');
    const img = document.querySelector('.pf img.bi');
    // > 1: a page without its raster shows the reader's 1 px placeholder.
    return pages.length > 0 && img && img.complete && img.naturalWidth > 1;
  }).catch(() => false), timeoutMs, stepMs);
}

function entryDirs(cache) {
  return fs.readdirSync(cache).filter((name) => /^[a-f0-9]{6,32}$/.test(name));
}

// Requests the origin saw for one path since a time.
function originHits(log, pathname, since) {
  return log.filter((r) => r.path === pathname && r.t >= since);
}

function describe(log, since) {
  return JSON.stringify(log.filter((r) => r.t >= since)
    .map((r) => `${r.t - since} ${r.path} ${r.mode || 'daemon'}${r.signedIn ? ' signed-in' : ''}`));
}

// Measure navigation to a decoded, visible raster across two animation frames.
async function firstPaint(page, url) {
  const start = performance.now();
  await gotoLoose(page, url);
  await page.waitForFunction(() => {
    const image = document.querySelector('#pf1 img.bi');
    if (!image?.complete || image.naturalWidth < 2) return false;
    const rect = image.getBoundingClientRect();
    return rect.width > 0 && rect.bottom > 0 && rect.top < innerHeight;
  }, null, { timeout: 15000 }).catch(async (error) => {
    const state = await page.evaluate(() => ({
      contentType: document.contentType, pages: document.querySelectorAll('.pf').length,
      opening: !!document.getElementById('pdfv-opening'),
    })).catch(() => null);
    throw new Error(`${url} → ${page.url()} ${JSON.stringify(state)}: ${error.message}`);
  });
  const documentMs = await page.evaluate(async () => {
    const image = document.querySelector('#pf1 img.bi');
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const deadline = performance.now() + 15000;
    // The initial raster may be replaced by a sharper one during decode.
    while (performance.now() < deadline) {
      const src = image.currentSrc;
      if (image.complete && image.naturalWidth > 1) {
        try {
          await image.decode();
          await frame();
          await frame();
          if (src === image.currentSrc && image.complete && image.naturalWidth > 1) {
            return Math.round(performance.now());
          }
        } catch (_) { /* superseded raster, wait for its replacement */ }
      }
      await frame();
    }
    throw new Error('first visible raster did not settle');
  });
  if (page.url().split('#')[0] !== url) throw new Error(`wrong address: ${page.url()}`);
  return { elapsed: Math.round(performance.now() - start), document: documentMs };
}

async function measureStartup(context, tmp, publicOrigin) {
  const page = await context.newPage();
  const burners = [];
  const load = Number(process.env.PDFV_STARTUP_LOAD || 0);
  const samples = [];
  try {
    for (let i = 0; i < load; i++) burners.push(spawn('node', ['-e', 'for (;;) {}'], { stdio: 'ignore' }));
    await page.goto(`${ORIGIN}/login`);
    await firstPaint(page, `${ORIGIN}/gated/warmup.pdf`);
    await page.goto('about:blank');
    for (let i = 0; i < 8; i++) {
      const local = path.join(tmp, `Local ${i}.pdf`);
      // Vary content so the daemon never shares a cached local entry across repetitions.
      const body = Buffer.concat([Buffer.from(i % 4 < 2 ? PDF : GATED_PDF), Buffer.from(`\n% trial ${i}\n`)]);
      fs.writeFileSync(local, body);
      fs.utimesSync(local, 1000, 1000);
      const file = require('url').pathToFileURL(local).href;
      const recent = i % 2 === 0;
      if (recent) fs.utimesSync(local, new Date(), new Date());
      for (const [scenario, url] of [
        [recent ? 'local-recent' : 'local-existing', file],
        ['public', `${publicOrigin}/startup/public-${i}.pdf`],
        ['gated', `${ORIGIN}/gated/trial-${i}.pdf`],
      ]) {
        const sample = { scenario, ...await firstPaint(page, url) };
        samples.push(sample);
        await page.goto('about:blank');
      }
    }
    const summary = {};
    for (const scenario of ['all', ...new Set(samples.map(s => s.scenario))]) {
      const sorted = samples.filter(s => scenario === 'all' || s.scenario === scenario)
        .map(s => s.elapsed).sort((a, b) => a - b);
      summary[scenario] = { n: sorted.length, p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
        p90: sorted[Math.ceil(sorted.length * 0.9) - 1] };
    }
    console.log(JSON.stringify({ load, summary, samples }));
  } finally {
    for (const burner of burners) burner.kill();
    await page.close();
  }
}

// Install the probe before the viewer starts. Marks use the document's
// clock so Playwright round trips and CPU contention in the driver do not
// inflate the first-paint measurement.
function markColdReaderMilestones() {
  let first = false, sharp = false, text = false;
  document.addEventListener('load', (event) => {
    const image = event.target;
    if (!image?.matches?.('#pf1 img.bi') || image.naturalWidth < 2 || sharp) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const rect = image.getBoundingClientRect();
      if (!image.complete || image.naturalWidth < 2 || rect.width <= 0 || rect.bottom <= 0 || rect.top >= innerHeight) return;
      if (!first) performance.mark('pdfv-bench-first');
      first = true;
      if (!sharp && image.naturalWidth >= Math.round(rect.width * devicePixelRatio) - 1) {
        sharp = true;
        performance.mark('pdfv-bench-sharp');
      }
    }));
  }, true);
  const observer = new MutationObserver(() => {
    if (text || document.documentElement?.dataset.readerText !== 'complete'
        || document.querySelector('[data-reader-pending]')) return;
    const pages = document.querySelectorAll('.pf');
    if (!pages[pages.length - 1]?.querySelector('.t')) return;
    text = true;
    performance.mark('pdfv-bench-text');
    observer.disconnect();
  });
  observer.observe(document, { attributes: true, subtree: true, attributeFilter: ['data-reader-text'] });
}

async function measureColdReader(context, tmp, directory) {
  const files = fs.readdirSync(directory).filter(name => name.endsWith('.pdf')).sort();
  if (!files.length) throw new Error('provide text PDFs for --cold-reader');
  const docs = files.map(name => ({ name, bytes: fs.readFileSync(path.join(directory, name)) }));
  await context.addInitScript(markColdReaderMilestones);
  const page = await context.newPage();
  const load = Number(process.env.PDFV_STARTUP_LOAD || 0);
  const repeats = Number(process.env.PDFV_COLD_REPEATS || 4);
  const burners = [];
  const samples = [];
  try {
    for (let i = 0; i < load; i++) burners.push(spawn('node', ['-e', 'for (;;) {}'], { stdio: 'ignore' }));
    for (let trial = -1; trial < repeats; trial++) {
      for (const doc of trial < 0 ? docs.slice(0, 1) : docs) {
        const local = path.join(tmp, `${trial}-${doc.name}`);
        fs.writeFileSync(local, Buffer.concat([doc.bytes, Buffer.from(`\n% cold trial ${trial}\n`)]));
        fs.utimesSync(local, 1000, 1000);
        const url = require('url').pathToFileURL(local).href;
        await gotoLoose(page, url);
        const marks = await page.waitForFunction(() => {
          const when = metric => performance.getEntriesByName('pdfv-bench-' + metric)[0]?.startTime;
          const first = when('first'), sharp = when('sharp'), text = when('text');
          return first && sharp && text ? { first: Math.round(first), sharp: Math.round(sharp),
            text: Math.round(Math.max(text, sharp)) } : null;
        }, null, { timeout: 120000 });
        const timing = await marks.jsonValue();
        await marks.dispose();
        if (page.url().split('#')[0] !== url) throw new Error(`wrong address: ${page.url()}`);
        if (trial >= 0) {
          const sample = { fixture: doc.name, trial, ...timing };
          samples.push(sample);
          console.log(JSON.stringify(sample));
        }
        await page.goto('about:blank');
      }
    }
    const summary = {};
    for (const fixture of ['all', ...files]) {
      const matching = samples.filter(s => fixture === 'all' || s.fixture === fixture);
      summary[fixture] = {};
      for (const metric of ['first', 'sharp', 'text']) {
        const sorted = matching.map(s => s[metric]).sort((a, b) => a - b);
        summary[fixture][metric] = { n: sorted.length, p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
          p90: sorted[Math.ceil(sorted.length * 0.9) - 1] };
      }
    }
    console.log(JSON.stringify({ load, summary }));
  } finally {
    for (const burner of burners) burner.kill();
    await page.close();
  }
}

// A page that opens its own PDF from a script shares its origin and keeps a
// handle on the tab. It must not get at the library or at other documents.
async function checkOpener(context, tmp) {
  const secret = 'Private minutes';
  const file = path.join(tmp, secret + '.pdf');
  fs.writeFileSync(file, Buffer.concat([GATED_PDF, Buffer.from('\n% private\n')]));
  const read = await fetch(`${DAEMON}/read?path=${encodeURIComponent(file)}`, { redirect: 'manual' });
  const hash = (read.headers.get('location') || '').match(/\/r\/([a-f0-9]+)\//)?.[1];
  if (!hash) throw Error('private document not registered: HTTP ' + read.status);
  const opener = await context.newPage();
  const foreign = [];
  const onRequest = req => { if (req.url().startsWith(DAEMON) && decodeURIComponent(new URL(req.url()).pathname).includes(hash)) foreign.push(req.url()); };
  // The page puts the other document's hash into the reader from the first
  // moment, plainly and as the daemon would also read it.
  const openTab = async spelled => {
    const [tab] = await Promise.all([context.waitForEvent('page'), opener.evaluate(spelled => {
      const tab = window.tab = window.open('/open/doc.pdf');
      setInterval(() => { try {
        const root = tab.document.documentElement, meta = root.querySelector('meta[name="pdf2html-hash"]');
        if (meta) meta.content = spelled;
        if (root.dataset.readerTextSrc) root.dataset.readerTextSrc = `/r/${spelled}/text/`;
      } catch { /* closed or moving */ } }, 0);
    }, spelled)]);
    if (!await readerReady(tab)) throw Error('reader did not open: ' + tab.url());
    return tab;
  };
  try {
    await opener.goto(ORIGIN + '/gated/notes.html');
    context.on('request', onRequest);
    let tab = await openTab('%' + hash.charCodeAt(0).toString(16) + hash.slice(1));
    const seen = await opener.evaluate(async name => {
      const doc = window.tab.document;
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      const press = options => doc.dispatchEvent(new window.tab.KeyboardEvent('keydown',
        { bubbles: true, cancelable: true, ...options }));
      press({ key: 'p', code: 'KeyP', metaKey: true });
      await wait(1500);
      const listed = !!doc.getElementById('pdf2html-finder') || doc.body.textContent.includes(name);
      doc.querySelector('[data-tab="thumbs"]').click();
      doc.body.classList.add('sidebar-shown');
      await wait(1500);
      return { listed };
    }, secret);
    check('the page that opened a PDF cannot make quick open list the library', !seen.listed);
    await tab.close();
    tab = await openTab(hash);
    await tab.bringToFront();
    await tab.waitForTimeout(1500);
    check('nor point its reader at another document', foreign.length === 0, foreign.join(' '));
    await tab.keyboard.press('Meta+p');
    // The list only draws the rows in view: ask for the document by name.
    const field = '#pdf2html-finder input';
    if (await waitFor(() => tab.evaluate(field => !!document.querySelector(field), field), 5000)) await tab.fill(field, secret);
    check('the reader\'s own keys still open the library there', !!await waitFor(() =>
      tab.evaluate(name => document.getElementById('pdf2html-finder')?.textContent.includes(name), secret), 5000));
    await tab.close();
  } finally {
    context.off('request', onRequest);
    await opener.close();
  }
}

async function checkEarlyPaper(context, cache) {
  const page = await context.newPage();
  const small = makePdf(3, 120000, 4 * 1024 * 1024);
  const scattered = makePdf(3, 120000, 6 * 1024 * 1024, 3 * 1024 * 1024);
  try {
    for (const [index, mode] of ['normal', 'revision', 'date', 'tag', 'bounds', 'prefix', 'blocks'].entries()) {
      const mismatch = ['revision', 'date', 'tag', 'bounds'].includes(mode);
      const pdf = mode === 'prefix' || mode === 'blocks' ? scattered : small;
      const name = '2201.0900' + (index + 1);
      const entry = { name, pdf, mode, requests: [] };
      papers.set(name, entry);
      const url = ORIGIN + '/pdf/' + name;
      const hash = require('crypto').createHash('sha256').update(url.split('://')[1]).digest('hex').slice(0, 16);
      const dir = path.join(cache, hash, '_source');
      const posts = [];
      const onRequest = req => {
        if (req.url() === DAEMON + '/extension/landing') posts.push(req);
      };
      context.on('request', onRequest);
      try {
        await gotoLoose(page, url + '#page=2');
        if (!await waitFor(() => entry.requests.length, 5000, 30)) throw Error('supplementary range missing');
        const h = entry.requests[0];
        check('the pinned tail carries no cookies or referrer (' + mode + ')',
          h.range === 'bytes=' + (pdf.length - 640 * 1024) + '-' + (pdf.length - 1) && !h.cookie && !h.referer &&
          !h['if-unmodified-since']);
        if (mismatch) {
          await sleep(250);
          check('a mismatched ' + mode + ' never reaches the renderer', posts.length === 0 && !(await readerHash(page)));
        } else {
          await page.waitForFunction(() => {
            const frame = document.querySelector('#pf2');
            const img = frame?.querySelector('img.bi');
            return frame?.querySelector('.t') && img.complete && !document.querySelector('#pdfv-opening')
              && Math.abs(frame.getBoundingClientRect().top) < 25
              && img.naturalWidth >= Math.round(frame.getBoundingClientRect().width * devicePixelRatio);
          }, null, { timeout: 6000 });
          check('a sharp selectable page precedes the full source and does not enter the cache',
            posts.length === (pdf === small ? 1 : 2) && !fs.existsSync(dir) && await readerHash(page) === hash);
          if (mode === 'prefix') {
            check('a needed image already received from Chrome is never fetched again', entry.requests.length === 1);
          } else if (mode === 'blocks') {
            const next = entry.requests[1];
            check('a separate image block only uses the pinned revision without credentials',
              entry.requests.length === 2 && next.range !== h.range && !next.cookie && !next.referer);
          }
          const top = await page.locator('#page-container').evaluate(el => el.scrollTop);
          await page.mouse.move(600, 400);
          await page.mouse.wheel(0, 75);
          await page.waitForFunction(y => document.getElementById('page-container').scrollTop > y + 10, top);
          await page.locator('#pf2 .t').first().evaluate(node => getSelection().selectAllChildren(node));
        }
      } finally {
        context.off('request', onRequest);
        entry.release?.();
        papers.delete(name);
      }
      await page.waitForFunction(() => document.documentElement.dataset.readerText === 'complete'
        && document.querySelector('#pf2 a.l') && document.querySelectorAll('.pf .t').length === 3, null, { timeout: 10000 });
      if (!mismatch) {
        check('selection survives link hydration and the original tab stays on page 2',
          page.url() === url + '#page=2' && await page.evaluate(() =>
            getSelection().toString().includes('Gated notes page 2') && document.querySelectorAll('#pf2 a.l').length === 1));
      }
      const saved = fs.readFileSync(path.join(dir, name + 'v1.pdf'));
      check('the original response is complete and byte-identical after ' + (mismatch ? 'fallback' : 'early paint'),
        saved.equals(pdf));
    }
    for (const mode of ['mixed', 'changed']) {
      const name = mode === 'mixed' ? '2201.09008' : '2201.09009';
      const pdf = mode === 'mixed' ? makePdf(3, 120000, 4 * 1024 * 1024, 0, true) : small;
      const entry = { name, pdf, mode, requests: [] };
      const url = ORIGIN + '/pdf/' + name;
      const hash = require('crypto').createHash('sha256').update(url.split('://')[1]).digest('hex').slice(0, 16);
      papers.set(name, entry);
      try {
        await gotoLoose(page, url + '#page=3');
        await page.waitForFunction(() => document.querySelector('#pf3 .t')
          && document.querySelector('#pf3 img.bi').naturalWidth > 1 && !document.querySelector('#pdfv-opening'),
          null, { timeout: 6000 });
        const before = await page.evaluate(() => {
          const pf = document.getElementById('pf3');
          getSelection().selectAllChildren(pf.querySelector('.t'));
          return { top: pf.getBoundingClientRect().top, height: document.getElementById('pf2').style.height };
        });
        entry.release();
        entry.released = true;
        if (mode === 'changed') {
          check('mismatching bytes with identical headers trigger a normal reload',
            !!await waitFor(() => entry.reloaded, 6000, 30));
        }
        await page.waitForFunction(() => document.documentElement.dataset.readerText === 'complete'
          && document.querySelector('#pf3 a.l') && !document.querySelector('embed,object'), null, { timeout: 10000 });
        if (mode === 'mixed') {
          check('correcting a preceding sheet preserves the target page and selection', await page.evaluate(before =>
            before.height === '792px' && document.getElementById('pf2').style.height === '1000px'
            && Math.abs(document.getElementById('pf3').getBoundingClientRect().top - before.top) < 2
            && getSelection().toString().includes('Gated notes page 3'), before));
          await page.locator('#pf2').evaluate(pf => pf.scrollIntoView());
          await page.waitForFunction(() => {
            const frame = document.getElementById('pf2');
            const image = frame.querySelector('img.bi');
            return image.complete && image.naturalWidth >= Math.round(frame.getBoundingClientRect().width * devicePixelRatio)
              && Math.abs(image.naturalWidth / image.naturalHeight - .74) < .002;
          }, null, { timeout: 6000 });
          check('the new dimensions are used for the next sharp raster', true);
        }
        check('only one tail request and the complete original stored for ' + mode, entry.requests.length === 1
          && fs.readFileSync(path.join(cache, hash, '_source', name + 'v1.pdf')).equals(pdf));
      } finally {
        if (!entry.released) entry.release?.();
        papers.delete(name);
      }
    }
    // Keep the original incomplete. The first file needs 32 KiB and
    // a separate directory. The second needs a large illustration from
    // the original, plus two adjacent sections covering the final MiB.
    // The remaining files keep the end of the illustration out of the
    // original response until the reader asks for the missing section.
    for (const [name, mode] of [
      ['2201.09011', 'narrow'], ['2201.09017', 'prefix'], ['2201.09023', 'cover-split'],
      ['2201.09024', 'cover-refused'], ['2201.09025', 'cover-changed'],
      ['2201.09026', 'cover-race'], ['2201.09027', 'cover-extend'],
    ]) {
      const split = mode.startsWith('cover-');
      const cover = mode === 'prefix';
      const extend = mode === 'cover-extend';
      const pdf = extend ? makePdf(3, 512 * 1024, 7 * 1024 * 1024, 2176 * 1024, false, 244 * 1024)
        : split ? makePdf(3, 2176 * 1024, 7 * 1024 * 1024, 0, false, 244 * 1024)
        : cover ? makePdf(3, 3 * 1024 * 1024, 6 * 1024 * 1024, 0, false, 560 * 1024)
        : makePdf(3, 12000, 8 * 1024 * 1024, 0, false, 448 * 1024);
      const url = ORIGIN + '/pdf/' + name;
      const key = require('crypto').createHash('sha256').update(url.split('://')[1]).digest('hex').slice(0, 16);
      const entry = { name, pdf, mode, requests: [] };
      const attempts = [];
      const onRequest = req => {
        if (req.url() === DAEMON + '/extension/landing') {
          attempts.push(JSON.parse(decodeURIComponent(req.headers()['x-pdfv-stream'])));
          // The first joined read only reaches the image dictionary.
          // Allow the remaining image to arrive after the reader tries it.
          if (extend && !entry.extended && attempts.at(-1).headBytes > 1024 * 1024) {
            entry.extended = true;
            entry.extend(4 * 1024 * 1024);
          }
        }
      };
      context.on('request', onRequest);
      papers.set(name, entry);
      try {
        await gotoLoose(page, url + '#page=1');
        await page.waitForFunction(() => {
          const p = document.getElementById('pf1');
          return p?.querySelector('.t') && p.dataset.pdf2htmlRasterState === 'ready' &&
            p.querySelector('img.bi').naturalWidth >= Math.round(p.getBoundingClientRect().width * devicePixelRatio) &&
            !document.querySelector('#pdfv-opening');
        }, null, { timeout: 6000 });
        const ranges = entry.requests.map(h => h.range.slice(6).split('-').map(Number));
        const joined = attempts.find(m => m.headBytes > 1024 * 1024);
        check(split ? 'only the missing part of the cover is requested for ' + mode
          : cover ? 'a cover image uses the incoming prefix and only fetches the final MiB'
          : 'the first page skips the gap between its directory and the tail',
          ranges.length === (split ? 3 : 2) && ranges[0][0] === pdf.length - 128 * 1024 && ranges[0][1] === pdf.length - 1 &&
          (split ? ranges[1][0] >= pdf.length - 1024 * 1024 && ranges[1][1] < ranges[0][0]
            && ranges[2][0] >= 1536 * 1024 && ranges[2][1] + 1 === joined?.headBytes
            && joined.headBytes < 2304 * 1024
            && ranges.slice(1).reduce((sum, [a, b]) => sum + b - a + 1, 0) <= 2 * 1024 * 1024
            : cover ? ranges[1][0] === pdf.length - 1024 * 1024 && ranges[1][1] + 1 === ranges[0][0]
            && attempts.at(-1)?.headBytes === 4 * 1024 * 1024
            : ranges[1][1] + 1 < ranges[0][0] && ranges[1][1] - ranges[1][0] + 1 <= 192 * 1024) &&
          entry.requests.every(h => !h.cookie && !h.referer) && !fs.existsSync(path.join(cache, key, '_source')));
        if (mode === 'cover-race') {
          check('the incoming cover cancels the outstanding section', !!await waitFor(() => entry.canceled, 3000, 20));
        }
        if (extend) {
          check('a second missing object uses only the original up to 4 MiB',
            entry.extended && attempts.at(-1).headBytes === 4 * 1024 * 1024 && entry.requests.length === 3);
        }
        await page.locator('#pf1 .t').first().evaluate(node => getSelection().selectAllChildren(node));
        entry.release();
        entry.released = true;
        if (mode === 'cover-changed') {
          check('a changed byte in the joined cover forces a reload', !!await waitFor(() => entry.reloaded, 6000, 30));
        }
        await page.waitForFunction(() => document.documentElement.dataset.readerText === 'complete' &&
          document.querySelector('#pf1 a.l') && !document.querySelector('embed,object'), null, { timeout: 10000 });
        check('original bytes stored and selection retained unless reloaded for ' + name,
          (mode === 'cover-changed' || await page.evaluate(() => getSelection().toString().includes('Gated notes page 1'))) &&
          fs.readFileSync(path.join(cache, key, '_source', name + 'v1.pdf')).equals(pdf));
      } finally {
        context.off('request', onRequest);
        entry.pending?.destroy();
        if (!entry.released) entry.release?.();
        papers.delete(name);
      }
    }
    // Both bookmarks are in an unrelated block. Even when quick open has
    // indexed the empty outline, it must pick up the real destinations.
    {
      const name = '2201.09018';
      const pdf = makePdf(3, 12000, 9 * 1024 * 1024, 0, false, 0, true);
      const entry = { name, pdf, mode: 'narrow', requests: [] };
      const url = ORIGIN + '/pdf/' + name;
      const key = require('crypto').createHash('sha256').update(url.split('://')[1]).digest('hex').slice(0, 16);
      papers.set(name, entry);
      try {
        await gotoLoose(page, url);
        await page.waitForFunction(() => document.querySelector('#outline[aria-busy="true"]') &&
          document.querySelector('#pf1 .t') && document.querySelector('#pf1 img.bi')?.naturalWidth > 500,
        null, { timeout: 5000 });
        check('a distant outline never delays a sharp cover or triggers another request',
          entry.requests.length === 1 && !fs.existsSync(path.join(cache, key, '_source')));
        await page.keyboard.press('Meta+o');
        const finder = page.locator('#pdf2html-finder-input');
        await finder.fill('Appendix', { timeout: 3000 });
        check('a pending outline exposes no misleading destination',
          await page.locator('#outline a, .pdf2html-finder-row[data-kind="section"]').count() === 0);
        entry.release();
        entry.released = true;
        await page.waitForFunction(() => !document.querySelector('#outline[aria-busy]') &&
          document.querySelector('#pf1 a.l') && document.querySelector('#outline .pdf2html-active') &&
          document.querySelector('.pdf2html-finder-row[data-kind="section"]'), null, { timeout: 6000 });
        check('the current chapter, typed query and keyboard focus survive the outline arriving',
          await page.evaluate(() => document.querySelectorAll('#outline a').length === 2 &&
            document.querySelector('#outline .pdf2html-active').textContent === 'Introduction' &&
            document.activeElement === document.getElementById('pdf2html-finder-input') &&
            document.activeElement.value === 'Appendix'));
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelector('#pf3').getBoundingClientRect().top < 50 &&
          document.querySelector('#outline .pdf2html-active')?.textContent === 'Appendix', null, { timeout: 4000 });
        check('the new destination works and the stored document is the complete response',
          fs.readFileSync(path.join(cache, key, '_source', name + 'v1.pdf')).equals(pdf));
      } finally {
        if (!entry.released) entry.release?.();
        papers.delete(name);
      }
    }
    // A smaller transfer only needs a tail when the original is slow.
    // The jump needs an image beyond the first MiB of the original.
    for (const [name, mode, pdf] of [
      ['2201.09012', 'narrow', makePdf(3, 12000, 3 * 1024 * 1024)],
      ['2201.09013', 'quick', makePdf(3, 12000, 3 * 1024 * 1024)],
      ['2201.09014', 'prefix', makePdf(3, 12000, 2 * 1024 * 1024, 4 * 1024 * 1024)],
    ]) {
      const number = mode === 'prefix' ? 2 : 1;
      const url = ORIGIN + '/pdf/' + name;
      const key = require('crypto').createHash('sha256').update(url.split('://')[1]).digest('hex').slice(0, 16);
      const entry = { name, pdf, mode, requests: [] };
      papers.set(name, entry);
      try {
        await gotoLoose(page, url + '#page=' + number);
        if (mode === 'quick') {
          if (!await waitFor(() => entry.release, 4000)) throw Error('missing main request');
          await sleep(500);
          check('a fast small download never asks for a second copy', entry.requests.length === 0);
        } else {
          await page.waitForFunction(n => {
            const frame = document.getElementById('pf' + n);
            return frame?.querySelector('.t') && frame.dataset.pdf2htmlRasterState === 'ready' &&
              frame.querySelector('img.bi').naturalWidth >= Math.round(frame.getBoundingClientRect().width * devicePixelRatio)
              && !document.querySelector('#pdfv-opening');
          }, number, { timeout: 6000 });
          const tail = mode === 'narrow' ? 384 : 640;
          check(mode === 'narrow' ? 'a slow small paper gets one short pinned tail'
            : 'the jump reads the large prefix from the original without refetching it',
            entry.requests.length === 1 && !entry.requests[0].cookie && !entry.requests[0].referer &&
            entry.requests[0].range === 'bytes=' + (pdf.length - tail * 1024) + '-' + (pdf.length - 1)
            && !fs.existsSync(path.join(cache, key, '_source')));
          await page.locator('#pf' + number + ' .t').first().evaluate(node => getSelection().selectAllChildren(node));
        }
        entry.release();
        entry.released = true;
        await page.waitForFunction(n => document.documentElement.dataset.readerText === 'complete' &&
          document.querySelector('#pf' + n + ' a.l') && !document.querySelector('embed,object'), number, { timeout: 10000 });
        check('the final original is exact and selection survives for ' + name,
          (mode === 'quick' ? !entry.requests.length :
            await page.evaluate(n => getSelection().toString().includes('Gated notes page ' + n), number)) &&
          fs.readFileSync(path.join(cache, key, '_source', name + 'v1.pdf')).equals(pdf));
      } finally {
        if (!entry.released) entry.release?.();
        papers.delete(name);
      }
    }
    // Finish the download while a render is already in flight. The
    // original may take longer to store than the page takes to draw.
    for (const renderFirst of [true, false]) {
      const name = renderFirst ? '2201.09015' : '2201.09016';
      const url = ORIGIN + '/pdf/' + name;
      const key = require('crypto').createHash('sha256').update(url.split('://')[1]).digest('hex').slice(0, 16);
      const entry = { name, pdf: small, mode: 'normal', requests: [] };
      const landing = DAEMON + '/extension/landing', stream = DAEMON + '/extension/stream';
      let render, upload;
      const holdRender = route => { render = route; };
      const holdUpload = route => { upload = route; };
      papers.set(name, entry);
      await context.route(landing, holdRender);
      await context.route(stream, holdUpload);
      try {
        await gotoLoose(page, url);
        if (!await waitFor(() => render, 4000, 20)) throw Error('expected a partial render');
        entry.release();
        entry.released = true;
        if (!await waitFor(() => upload, 4000, 20)) throw Error('original was not uploaded promptly');
        if (renderFirst) {
          const start = Date.now();
          await render.continue();
          render = null;
          const visible = await waitFor(() => page.evaluate(() => {
            const frame = document.getElementById('pf1');
            return !!frame?.querySelector('.t') && frame.dataset.pdf2htmlRasterState === 'ready'
              && frame.querySelector('img.bi').naturalWidth >= Math.round(frame.getBoundingClientRect().width * devicePixelRatio)
              && !document.querySelector('#pdfv-opening');
          }), 2500, 20);
          const elapsed = Date.now() - start;
          check('a render that finishes during storage opens the page in under a second',
            visible && elapsed < 1000 && !fs.existsSync(path.join(cache, key, '_source')), elapsed + ' ms');
          if (visible) await page.locator('#pf1 .t').first().evaluate(node => getSelection().selectAllChildren(node));
        }
        await upload.continue();
        upload = null;
        await page.waitForFunction(() => document.documentElement.dataset.readerText === 'complete'
          && document.querySelector('#pf1 a.l') && document.getElementById('pf1').dataset.pdf2htmlRasterState === 'ready'
          && !document.querySelector('#pdfv-opening'), null, { timeout: 10000 });
        check(renderFirst ? 'overlapping storage keeps the selection and exact original'
          : 'the complete original opens without waiting for a pending render',
          (!renderFirst || await page.evaluate(() => getSelection().toString().includes('Gated notes page 1'))) &&
          entry.requests.length === 1 && fs.readFileSync(path.join(cache, key, '_source', name + 'v1.pdf')).equals(small));
      } finally {
        if (!entry.released) entry.release?.();
        await render?.continue().catch(() => {});
        await upload?.continue().catch(() => {});
        await context.unroute(landing, holdRender);
        await context.unroute(stream, holdUpload);
        papers.delete(name);
      }
    }
    {
      const name = '2201.09022';
      const url = ORIGIN + '/pdf/' + name;
      const key = require('crypto').createHash('sha256').update(url.split('://')[1]).digest('hex').slice(0, 16);
      const entry = { name, mode: 'race', requests: [], pdf: makePdf(3, 30000, 6 * 1024 * 1024, 11 * 1024 * 1024) };
      papers.set(name, entry);
      try {
        await gotoLoose(page, url);
        if (!await waitFor(() => entry.pending, 5000, 20)) throw Error('expected an outstanding range');
        entry.extend(12 * 1024 * 1024);
        await page.waitForFunction(() => document.getElementById('pf1')?.dataset.pdf2htmlRasterState === 'ready'
          && document.querySelector('#pf1 .t'), null, { timeout: 6000 });
        check('the original beats an outstanding range beyond 8 MiB and cancels it',
          await waitFor(() => entry.canceled, 3000, 20) && entry.requests.length === 2
          && !fs.existsSync(path.join(cache, key, '_source')));
        entry.release();
        entry.released = true;
        await page.waitForFunction(() => document.querySelector('#pf1 a.l') && !document.querySelector('embed,object'));
        check('a canceled duplicate never changes the stored original',
          fs.readFileSync(path.join(cache, key, '_source', name + 'v1.pdf')).equals(entry.pdf));
      } finally {
        entry.pending?.destroy();
        if (!entry.released) entry.release?.();
        papers.delete(name);
      }
    }
    // The large version leaves later objects out of reach even after the
    // entire cover illustration has arrived in Chrome's original response.
    const figureWithTail = makePdf(3, 10 * 1024 * 1024, 8192, 0, false, 5 * 1024 * 1024);
    for (const [name, mode] of [
      ['2201.09010', 'figure'], ['2201.09019', 'extend'], ['2201.09020', 'refused'], ['2201.09021', 'changed'],
    ]) {
      const delayed = mode !== 'figure';
      const large = { name, mode, pdf: delayed ? figureWithTail : makePdf(3, 5 * 1024 * 1024, 8192), requests: [] };
      const endpoint = DAEMON + '/extension/figure';
      let chunks = 0;
      const handle = route => {
        ++chunks;
        return mode === 'refused' ? route.fulfill({ status: 409, body: '{}' }) : route.continue();
      };
      if (delayed) await context.route(endpoint, handle);
      papers.set(name, large);
      try {
        const url = ORIGIN + '/pdf/' + name;
        const key = require('crypto').createHash('sha256').update(url.split('://')[1]).digest('hex').slice(0, 16);
        await gotoLoose(page, url);
        await page.waitForFunction(() => document.querySelector('#pf1 .t')
          && document.querySelector('#pf1 img[data-reader-preview]')?.naturalWidth > 1
          && document.querySelector('.pdf2html-loading-figures') && !document.querySelector('#pdfv-opening'),
          null, { timeout: 6000 });
        const ink = img => {
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          canvas.width = 612;
          canvas.height = 792;
          ctx.drawImage(img, 0, 0, 612, 792);
          const count = (x, y, w, h) => {
            const pixels = ctx.getImageData(x, y, w, h).data;
            let total = 0;
            for (let i = 0; i < pixels.length; i += 4) if (pixels[i] < 230) ++total;
            return total;
          };
          return [count(70, 42, 300, 38), count(150, 150, 300, 200)];
        };
        const [words, blank] = await page.locator('#pf1 img[data-reader-preview]').evaluate(ink);
        check('actual text is sharp and the pending figure is labelled without declaring success',
          words > 100 && !blank && !fs.existsSync(path.join(cache, key, '_source'))
          && await page.evaluate(() => {
            const pf = document.getElementById('pf1');
            return pf.querySelector('[data-reader-preview]').naturalWidth >= Math.round(pf.getBoundingClientRect().width * devicePixelRatio)
              && pf.dataset.pdf2htmlRasterState === 'loading';
          }));
        await page.locator('#pf1 .t').first().evaluate(n => getSelection().selectAllChildren(n));
        await page.mouse.move(500, 400);
        await page.mouse.wheel(0, 80);
        await page.waitForFunction(() => document.getElementById('page-container').scrollTop > 40);
        const prior = await page.locator('#pf1').evaluate(pf => pf.getBoundingClientRect().top);
        if (delayed) {
          large.extend(11 * 1024 * 1024);
          if (mode === 'refused') {
            if (!await waitFor(() => chunks, 4000, 20)) throw Error('no request for the figure');
            check('a refused continuation leaves the labeled preview until the full response',
              await page.evaluate(() => !!document.querySelector('#pf1 img[data-reader-preview]') &&
                document.getElementById('pf1').dataset.pdf2htmlRasterState === 'loading'));
          } else {
            await page.waitForFunction(() => document.getElementById('pf1').dataset.pdf2htmlRasterState === 'ready'
              && !document.querySelector('[data-reader-preview],.pdf2html-loading-figures'),
              null, { timeout: 6000 });
            const [now, art] = await page.locator('#pf1 img.bi').evaluate(ink);
            check('the complete figure appears while later pages are still arriving',
              now === words && art > 30000 && chunks === 3 && large.requests.length === 2 &&
              !fs.existsSync(path.join(cache, key, '_source')));
            check('an early figure keeps the selection and scroll position',
              await page.evaluate(top => getSelection().toString().includes('Gated notes page 1')
                && Math.abs(document.getElementById('pf1').getBoundingClientRect().top - top) < 2, prior));
          }
        }
        large.release();
        large.released = true;
        if (mode === 'changed') {
          check('a mismatched block after an early figure forces a clean reload',
            !!await waitFor(() => large.reloaded, 6000, 30));
        }
        await page.waitForFunction(() => document.getElementById('pf1')?.dataset.pdf2htmlRasterState === 'ready'
          && !document.querySelector('[data-reader-preview],.pdf2html-loading-figures') && document.querySelector('#pf1 a.l'),
          null, { timeout: 8000 });
        const [same, figure] = await page.locator('#pf1 img.bi').evaluate(ink);
        if (mode === 'changed') {
          check('the correct image is available after the reload', same === words && figure > 30000);
        } else check('the full figure appears without moving or replacing text or losing selection',
          same === words && figure > 30000 && await page.evaluate(top =>
            Math.abs(document.getElementById('pf1').getBoundingClientRect().top - top) < 2 &&
            getSelection().toString().includes('Gated notes page 1'), prior));
        check('the large figure is present in the exact downloaded source',
          fs.readFileSync(path.join(cache, key, '_source', name + 'v1.pdf')).equals(large.pdf));
      } finally {
        if (!large.released) large.release?.();
        if (delayed) await context.unroute(endpoint, handle);
        papers.delete(name);
      }
    }
  } finally {
    await page.close();
  }
}

// A plain PDF of `pages` pages, each with its own number as text.
function plainPdf(name, pages, encrypted = false) {
  const kids = Array.from({ length: pages }, (_, i) => 5 + 2 * i);
  // Every page is also a named section, `section.<n>`, 192 px down.
  const names = kids.map((k, i) => `/section.${i + 1} [${k} 0 R /XYZ 72 600 null]`).join(' ');
  const objects = [`<< /Type /Catalog /Pages 2 0 R /Dests << ${names} >> >>`,
    `<< /Type /Pages /Kids [${kids.map((k) => k + ' 0 R').join(' ')}] /Count ${pages} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for (let n = 1; n <= pages; n++) {
    const text = `BT /F1 18 Tf 72 700 Td (${name} page ${n}) Tj ET`;
    objects.push(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${2 * n + 2} 0 R >>`);
  }
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => { const at = out.length; out += `${i + 1} 0 obj\n${body}\nendobj\n`; return at; });
  // A key no password matches: PDFium and Chrome's viewer both ask for one.
  const key = '<' + '5a'.repeat(32) + '>';
  const lock = encrypted ? `/Encrypt << /Filter /Standard /V 1 /R 2 /O ${key} /U ${key} /P -4 >> /ID [<00> <00>]` : '';
  const xref = out.length;
  return Buffer.from(out + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.map((at) => String(at).padStart(10, '0') + ' 00000 n \n').join('')
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${lock} >>\nstartxref\n${xref}\n%%EOF\n`);
}

// Pathname under /again/ → handler, set by the checks below.
const again = new Map();

// Opening a document again: its link has expired or moved, another tab reads
// it too, the daemon restarts, the extension is reloaded.
async function checkComingBack(context, worker, tmp, { cache, restart }) {
  const serve = (name, body, status = 200, type = 'application/pdf') => again.set('/again/' + name, (_req, res) => {
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length });
    res.end(body);
  });
  const link = (name) => `${ORIGIN}/again/${name}`;
  const pageAt = (page) => page.evaluate(() => {
    const seen = [...document.querySelectorAll('.pf')].map((frame) => {
      const r = frame.getBoundingClientRect();
      return [Math.min(r.bottom, innerHeight) - Math.max(r.top, 0), parseInt(frame.id.slice(2), 16)];
    }).sort((a, b) => b[0] - a[0])[0];
    return seen && seen[0] > 0 ? seen[1] : 0;
  }).catch(() => 0);
  const onPage = (page, n, ms = 8000) => waitFor(async () => await pageAt(page) === n, ms);
  const scrollTo = (page, n) => page.evaluate((id) => {
    const root = document.getElementById('page-container'), frame = document.getElementById(id);
    root.scrollTop += frame.getBoundingClientRect().top - root.getBoundingClientRect().top;
  }, 'pf' + n.toString(16));
  // Position saves wait for the scroll to end; the address follows it.
  const settled = (page, n) => waitFor(async () => (await onPage(page, n, 200)) && page.url().endsWith('#page=' + n), 5000)
    .then(() => sleep(400));
  const position = async (hash) => (await (await fetch(`${DAEMON}/entry/${hash}/state`)).json()).position?.value.page;
  // One group that cannot run does not hide the others.
  const group = (name, run) => run().catch((error) => check(name, false, String(error).slice(0, 300)));
  const page = await context.newPage();
  // The page being looked at is painted, wherever that is.
  const painted = (tab, ms = 10000) => waitFor(() => tab.evaluate(() => [...document.querySelectorAll('.pf')].some((frame) => {
    const r = frame.getBoundingClientRect(), image = frame.querySelector('img.bi');
    return r.bottom > 50 && r.top < innerHeight - 50 && image?.complete && image.naturalWidth > 1;
  })).catch(() => false), ms);
  const open = async (url, tab = page) => {
    await gotoLoose(tab, url);
    const hash = await waitFor(() => readerHash(tab), 10000);
    return hash && await painted(tab) ? hash : null;
  };
  // From the library: the tab tries the document's own address first, and
  // comes to rest there or at the stored copy.
  const fromDaemon = async (hash) => {
    await gotoLoose(page, `${VIEWER}/r/${hash}/`);
    await waitFor(() => !page.url().startsWith(VIEWER) || page.url().includes('_pdfvw=local'), 10000);
    await sleep(1000);
    return await waitFor(() => readerHash(page), 10000) === hash && await painted(page) ? hash : null;
  };
  // An opened address gets its rule at the worker's next sync, every 30 s.
  const known = (count, pathname) => waitFor(async () => {
    await worker.evaluate(() => syncCachedRules());
    return (await dynamicRules(worker)).filter((r) => (r.condition.urlFilter || r.condition.regexFilter)
      .includes('again/' + pathname)).length === count;
  }, 8000);

  // ------------------------------------------------ expired, removed, moved
  await group('links that expired', async () => {
    serve('signed', plainPdf('Signed', 3));
    const signed = await open(link('signed') + '?X-Amz-Signature=one');
    await known(1, 'signed');
    serve('signed', Buffer.from('<Error><Code>AccessDenied</Code></Error>'), 403, 'application/xml');
    const direct = await open(link('signed') + '?X-Amz-Signature=one');
    const fromLibrary = await fromDaemon(signed);
    check('an expired link opens the stored copy, at its address and from the library',
      signed && direct === signed && fromLibrary === signed, JSON.stringify({ signed, direct, fromLibrary, url: page.url() }));
    serve('signed', Buffer.alloc(0), 410, 'text/plain');
    await gotoLoose(page, link('signed') + '?d=another');
    await sleep(3000);
    check('an error about another query of the same path is the site\'s to show', !await readerHash(page), page.url());
    await page.goto('about:blank');
    check('an address that answers with an empty error opens the stored copy',
      await open(link('signed') + '?X-Amz-Signature=one') === signed, page.url());
    serve('signed', Buffer.from('<!doctype html><title>Sign in</title>Sign in'), 200, 'text/html');
    check('a document from the library whose address shows a page opens the stored copy',
      await fromDaemon(signed) === signed && page.url().includes('_pdfvw=local'), page.url());
  });

  // ------------------------------------------------------ one path, many documents
  await group('documents told apart by the query', async () => {
    again.set('/again/view', (_req, res, url) => {
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.end(plainPdf('Paper ' + url.searchParams.get('id'), url.searchParams.get('id') === 'A' ? 9 : 4));
    });
    const paperA = await open(link('view') + '?id=A&v=1');
    await scrollTo(page, 5);
    await settled(page, 5);
    const paperB = await open(link('view') + '?id=B');
    const freshB = await pageAt(page);
    await known(2, 'view');
    const againA = await open(link('view') + '?v=2&id=A');
    check('documents told apart by ?id= stay two documents with their own places',
      paperA && paperB && paperA !== paperB && againA === paperA && freshB === 1 && Boolean(await onPage(page, 5)),
      JSON.stringify({ paperA, paperB, againA, freshB, at: await pageAt(page) }));
    // Addresses past Chrome's limit on a regex must not cost the others their
    // rules: the set goes in whole and is not installed again at every sync.
    const deep = 'deep/' + 'a-rather-long-folder-name/'.repeat(12) + 'paper.pdf';
    serve(deep, plainPdf('Deep', 2));
    const far = await open(link(deep));
    const named = await open(link('view') + '?id=' + 'Q7'.repeat(90) + '&context=faculty_scholarship');
    const both = far && named && await known(1, 'deep') && await known(3, 'view');
    check('long addresses get their rules without a reinstall at every sync',
      Boolean(both) && await worker.evaluate(() => _appliedRulesKey !== null), JSON.stringify({ far, named, both }));
  });

  // ------------------------------------------------------------- odd files
  await group('odd files', async () => {
    serve('junk.pdf', Buffer.concat([Buffer.from('\ufeff\r\n'), plainPdf('Junk', 2)]));
    check('a PDF with stray bytes before its header is read in place', Boolean(await open(link('junk.pdf'))), page.url());
    if (!await worker.evaluate(() => streamPdfs)) return skip('a PDF that asks for a password', 'only the stream route reads it before storing');
    const before = entryDirs(cache).length;
    serve('locked.pdf', plainPdf('Locked', 2, true));
    await gotoLoose(page, link('locked.pdf'));
    const locked = await waitFor(() => shownNatively(page), 10000);
    check('a PDF that asks for a password goes to Chrome\'s viewer and never enters the library',
      Boolean(locked) && entryDirs(cache).length === before, page.url());
  });

  // ------------------------------------------------------- the toolbar button
  await group('the toolbar button', async () => {
    serve('tool.pdf', plainPdf('Tool', 3));
    const press = () => worker.evaluate(async (address) => {
      const tab = (await chrome.tabs.query({})).find((t) => (t.url || '').startsWith(address));
      await toggleCurrentPdf(tab);
    }, link('tool.pdf'));
    const viaButton = async () => { await press(); const hash = await waitFor(() => readerHash(page), 8000); return hash && await painted(page) && hash; };
    await gotoLoose(page, link('tool.pdf') + '?_pdfvw=passthrough');
    await waitFor(() => shownNatively(page), 5000);
    const unread = await viaButton();
    await gotoLoose(page, link('tool.pdf') + '?_pdfvw=passthrough');
    await waitFor(() => shownNatively(page), 5000);
    const read = await viaButton();
    await press();
    const off = await waitFor(() => shownNatively(page), 8000);
    const on = await viaButton();
    check('in Chrome\'s viewer the toolbar button always brings the reader', Boolean(unread && read === unread && off && on === unread),
      JSON.stringify({ unread, read, off, on, url: page.url() }));
  });

  // ------------------------------------------------ page addresses, two tabs
  await group('page addresses and tabs', async () => {
    serve('long.pdf', plainPdf('Long', 40));
    const long = await open(link('long.pdf'));
    await page.evaluate(() => { location.hash = '#page=20'; });
    const jumped = await onPage(page, 20);
    await settled(page, 20);
    await page.goBack({ waitUntil: 'commit' }).catch(() => {});
    const returned = await onPage(page, 1);
    check('another #page= in an open document goes there, and Back returns', Boolean(jumped && returned),
      JSON.stringify({ jumped, returned, at: await pageAt(page) }));
    // A link to a named section, in a new tab, in the open document and for
    // a name the PDF does not have: the last place read, which is not lost.
    const sectionAt = (tab, n) => waitFor(async () => await pageAt(tab) === n && Math.abs(await tab.evaluate((id) => {
      const frame = document.getElementById(id).getBoundingClientRect();
      return frame.top + 192 * frame.width / 612;
    }, 'pf' + n.toString(16))) < 3, 8000);
    const linked = await context.newPage();
    await open(link('long.pdf') + '#nameddest=section.12', linked);
    const named = await sectionAt(linked, 12);
    await linked.evaluate(() => { location.hash = '#section.33'; });
    const bare = await sectionAt(linked, 33);
    await settled(linked, 33);
    await linked.close();
    const unknown = await context.newPage();
    await open(link('long.pdf') + '#nameddest=nowhere', unknown);
    const kept = await onPage(unknown, 33);
    await sleep(600);
    const still = await position(long) === 33;
    await unknown.close();
    check('a link to a named section opens there', Boolean(named && bare && kept && still),
      JSON.stringify({ named, bare, kept, still, saved: await position(long) }));
    await page.bringToFront();
    await scrollTo(page, 5);
    await settled(page, 5);
    const second = await context.newPage();
    await open(link('long.pdf'), second);
    await scrollTo(second, 30);
    await settled(second, 30);
    await page.bringToFront();
    await page.reload({ waitUntil: 'commit' }).catch(() => {});
    await painted(page);
    const own = await onPage(page, 5);
    await second.close();
    await sleep(1000);
    const untouched = await position(long) === 30;
    const third = await context.newPage();
    await open(link('long.pdf'), third);
    const shared = await onPage(third, 30);
    await third.close();
    await page.bringToFront();
    await scrollTo(page, 7);
    const readOn = await waitFor(async () => await position(long) === 7, 4000);
    check('two tabs of one document each keep their place on reload; a new tab gets the last one read',
      Boolean(own && untouched && shared && readOn),
      JSON.stringify({ own, untouched, shared, readOn, at: await pageAt(page), saved: await position(long) }));
  });

  // ---------------------------------------------------------- local files
  await group('local files', async () => {
    const fileAccess = await worker.evaluate(() => chrome.extension.isAllowedFileSchemeAccess());
    if (fileAccess) {
      const file = path.join(tmp, 'Moved later.pdf');
      const address = require('url').pathToFileURL(file).href;
      fs.writeFileSync(file, plainPdf('Moved', 3));
      // Chrome opens its old tabs while the worker is still starting, which
      // then misses the response: drop one record of it.
      await worker.evaluate(() => { opening.set = () => { delete opening.set; return opening; }; });
      const moved = await open(address);
      check('a local PDF opened before the worker was ready is still read in place', Boolean(moved), page.url());
      await sleep(500);
      fs.unlinkSync(file);
      check('a local PDF that was moved or deleted opens from the stored copy',
        moved && await open(`${VIEWER}/r/${moved}/`) === moved && page.url().startsWith(VIEWER), page.url());
    } else skip('local PDFs that come back', 'no file access');
  });

  // ------------------------------------------------------- daemon restarts
  await group('a daemon restart', async () => {
    await open(link('long.pdf'));
    serve('meanwhile.pdf', plainPdf('Meanwhile', 3));
    const meanwhile = await context.newPage();
    await restart(async () => {
      await scrollTo(page, 25);
      await gotoLoose(meanwhile, link('meanwhile.pdf'));
      await sleep(1500);
    });
    const opened = await waitFor(() => readerHash(meanwhile), 12000);
    await page.bringToFront();
    const appeared = await waitFor(() => page.evaluate(() => {
      const frame = document.getElementById('pf19'), image = frame?.querySelector('img.bi');
      return image?.complete && image.naturalWidth > 1 && !!frame.querySelector('.t');
    }).catch(() => false), 12000);
    check('a page scrolled to while the daemon restarts still appears', Boolean(appeared));
    const inPlace = meanwhile.url().startsWith(link('meanwhile.pdf')) || !await worker.evaluate(() => streamPdfs);
    check('a PDF opened while the daemon restarts is read in place', Boolean(opened) && inPlace, meanwhile.url());
    await meanwhile.close();
  });

  // ------------------------------------------------------ extension reload
  await group('an extension reload', async () => {
    // Last: `worker` is the old extension's from here on.
    const long = await readerHash(page);
    await scrollTo(page, 12);
    await settled(page, 12);
    // Another reader, out of sight behind this tab, and a page of a site
    // that happens to carry the same fragment.
    serve('behind.pdf', plainPdf('Behind', 9));
    const behind = await context.newPage();
    await open(link('behind.pdf'), behind);
    await settled(behind, 1);
    serve('form', Buffer.from('<!doctype html><title>Form</title><input>'), 200, 'text/html');
    const form = await context.newPage();
    await form.goto(link('form') + '#page=2');
    await form.fill('input', 'typed');
    await page.bringToFront();
    const id = worker.url().split('/')[2];
    const settings = await context.newPage();
    await settings.goto('chrome://extensions');
    await settings.evaluate(async (ext) => {
      await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
      await chrome.developerPrivate.reload(ext, { failQuietly: true });
    }, id);
    await sleep(1500);
    // Not looked at yet, and already whole: its new page script answers.
    const answer = await waitFor(() => behind.evaluate(() => performance.getEntriesByType('navigation')[0].type === 'reload'), 8000)
      && await waitFor(() => readerHash(behind), 8000);
    check('after the extension is reloaded a reader in a background tab is loaded again, other pages are not',
      Boolean(answer) && await form.inputValue('input') === 'typed', JSON.stringify({ answer }));
    await form.close();
    await behind.close();
    await settings.close();
    await page.bringToFront();
    await scrollTo(page, 14).catch(() => {});
    await sleep(2500);   // the tab loads again by itself
    const place = await painted(page) && await onPage(page, 14);
    await scrollTo(page, 16).catch(() => {});
    const saves = await waitFor(async () => await position(long) === 16, 4000);
    check('after the extension is reloaded an open tab repairs itself, keeps its page and saves again',
      Boolean(place && saves), JSON.stringify({ place, saves, at: await pageAt(page), saved: await position(long) }));
  });
  await page.close();
}

async function main() {
  // Real path: macOS's /var is a symlink, and per-entry file rules match the
  // resolved path the daemon stores, not a symlinked spelling of it.
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pdfv-verify-extension-'));
  const cleanup = [];
  const timings = {};
  try {
    for (const [port, host] of [[DAEMON_PORT, '127.0.0.1'], [ORIGIN_PORT, '::1']]) {
      if (!(await portFree(port, host))) throw new Error(`port ${port} on ${host} is already in use`);
    }
    const executablePath = findChromium();
    const extensionDir = path.join(tmp, 'extension');
    copyExtension(extensionDir);

    const originLog = [];
    const origin = await startOrigin(originLog);
    cleanup.push(() => new Promise((r) => origin.close(r)));
    let daemon = await startDaemon(tmp);
    const stopDaemon = async () => {
      try { process.kill(-daemon.child.pid, 'SIGTERM'); } catch (_) {}
      await sleep(300);
      try { process.kill(-daemon.child.pid, 'SIGKILL'); } catch (_) {}
    };
    cleanup.push(() => stopDaemon());
    const daemonLog = () => fs.readFileSync(daemon.logPath, 'utf8');
    const gatedHosts = () => {
      try {
        return JSON.parse(fs.readFileSync(path.join(daemon.cache, '_gated_hosts.json'), 'utf8')).hosts;
      } catch (_) {
        return [];
      }
    };
    console.log(`chromium: ${executablePath}`);
    console.log(`scratch: ${tmp}`);
    console.log(`origin: ${RTT_MS} ms per response, ${MBPS || 'unpaced'} Mbit/s; load ${os.loadavg().map((l) => l.toFixed(1)).join(' ')}`);

    const launched = await launch(path.join(tmp, 'profile'), extensionDir, executablePath);
    const { context } = launched;
    let worker = launched.worker;
    try {
      const cold = process.argv.indexOf('--cold-reader');
      if (cold !== -1) {
        await measureColdReader(context, tmp, process.argv[cold + 1]);
        return;
      }
      if (process.argv.includes('--startup')) {
        const publicOriginPort = ORIGIN_PORT + 1;
        const publicOrigin = await startOrigin(originLog, publicOriginPort);
        cleanup.push(() => new Promise((resolve) => publicOrigin.close(resolve)));
        await measureStartup(context, tmp, `http://[::1]:${publicOriginPort}`);
        return;
      }
      if (process.argv.includes('--again')) {
        await checkComingBack(context, worker, tmp, { cache: daemon.cache, restart: async (during) => {
          await stopDaemon();
          await during();
          daemon = await startDaemon(tmp);
        } });
        if (results.some(ok => !ok)) throw Error('coming-back checks failed');
        return;
      }
      const nativeStream = await worker.evaluate(() => !!(chrome.mimeHandler && chrome.runtime.getManifest().mime_types_handler));
      console.log('PDF transport:', nativeStream ? 'Chrome response stream' : 'legacy header rewrite');
      if (process.argv.includes('--landing')) {
        if (!nativeStream) throw Error('landing check needs the Chrome MIME handler');
        await checkEarlyPaper(context, daemon.cache);
        if (results.some(ok => !ok)) throw Error('landing checks failed');
        return;
      }
      if (process.argv.includes('--opener')) {
        await checkOpener(context, tmp);
        if (results.some(ok => !ok)) throw Error('opener checks failed');
        return;
      }
      const noRedirects = (await dynamicRules(worker)).every((r) => r.action.type !== 'redirect')
        && ['rules.json', 'rules-text.json'].every(file => JSON.parse(fs.readFileSync(path.join(extensionDir, file), 'utf8'))
          .every((r) => r.action.type !== 'redirect'));
      check('the extension redirects nothing: its rules only rewrite headers or allow', noRedirects);

      // ------------------------------------------------------------- open PDF
      const page = await context.newPage();
      async function checkDownload(expected, label, shortcut) {
        const pending = page.waitForEvent('download', { timeout: 10000 });
        if (shortcut) {
          await page.keyboard.press(shortcut);
        } else {
          await page.keyboard.press(':');
          await page.locator('#pdf2html-palette-input').fill('download');
          await page.keyboard.press('Enter');
        }
        const downloaded = await pending;
        const file = await downloaded.path();
        check(label, downloaded.suggestedFilename().endsWith('.pdf') && file && fs.readFileSync(file).equals(expected),
          `filename ${downloaded.suggestedFilename()}; failure ${await downloaded.failure()}`);
      }

      const errors = [];
      page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
      page.on('pageerror', (error) => errors.push(String(error)));
      page.on('response', (resp) => { if (resp.status() >= 400) errors.push(`${resp.status()} ${resp.url()}`); });
      let commits = trackCommits(page);
      let started = Date.now();
      const localRequests = [];
      page.on('request', (req) => {
        if (req.frame() === page.mainFrame() && /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(req.url())) localRequests.push(req.url());
      });
      await gotoLoose(page, `${ORIGIN}/open/doc.pdf`);
      const openHash = await waitFor(() => readerHash(page), 10000);
      const openReady = openHash ? await readerReady(page) : false;
      await sleep(900);
      check('open PDF is read in place with a ready raster and no console errors',
        Boolean(openHash && openReady) && errors.length === 0 && commits.length === 1 && !commits.some(isNative),
        `url ${page.url()}; commits ${JSON.stringify(commits)}; errors ${JSON.stringify(errors)}`);
      check('the address bar keeps the PDF\'s own URL, with the page fragment',
        page.url() === `${ORIGIN}/open/doc.pdf#page=1`, page.url());
      if (process.env.PDFV_VERIFY_SHOT) await page.screenshot({ path: process.env.PDFV_VERIFY_SHOT });
      const shape = await page.evaluate(() => ({
        mode: document.compatMode,
        title: document.title,
        font: getComputedStyle(document.querySelector('#pdf2html-pageno') || document.body).fontFamily,
        fonts: document.fonts.size,
        textLayer: document.querySelectorAll('.pf .t, .pf [data-reader-line], .pf .pc > :not(img)').length,
      }));
      check('the page is a standards-mode document with the reader\'s stylesheet, fonts and text',
        shape.mode === 'CSS1Compat' && /FK Grotesk/.test(shape.font) && shape.fonts > 0 && shape.textLayer > 0,
        JSON.stringify(shape));
      check('the page itself asks the daemon for nothing: every request goes through the extension',
        localRequests.length === 0, JSON.stringify(localRequests.slice(0, 5)));
      const openHits = originHits(originLog, '/open/doc.pdf', started);
      if (nativeStream) {
        check('public PDF uses just the navigation response, without a duplicate request',
          openHits.length === 1 && openHits[0].mode === 'navigate', describe(originLog, started));
      } else {
        check('open PDF is downloaded by the daemon, not through the browser session',
          openHits.some(r => r.mode === '') && openHits.every((r) => r.mode === '' || r.mode === 'navigate'),
          describe(originLog, started));
      }

      // Test Chrome's real HTTP cache before installing request interception.
      // Both a disk hit and a validated 304 set webRequest.fromCache.
      if (nativeStream) {
        for (const pathname of ['/open/daily.pdf', '/open/validate.pdf']) {
          // daily.pdf comes out of Chrome's cache without a question to the
          // host. The stored copy then shows at once and is checked behind it.
          const unasked = pathname.endsWith('daily.pdf');
          let original;
          const counts = [], requests = [], uploads = [];
          const pageCount = () => page.locator('.pf').count().catch(() => 0);
          const onUpload = request => { if (request.url() === DAEMON + '/extension/stream') uploads.push(request.url()); };
          context.on('request', onUpload);
          for (let n = 0; n < 3; n++) {
            await page.goto('about:blank');
            const offset = originLog.length;
            await gotoLoose(page, ORIGIN + pathname);
            if (unasked && n === 2) await waitFor(async () => { const c = await pageCount(); return c && c !== 10; }, 10000);
            const hash = await waitFor(() => readerHash(page), 10000);
            if (n === 0) original = hash;
            counts.push(hash && hash === original && await readerReady(page) ? await pageCount() : 0);
            await sleep(300);
            requests.push(originLog.slice(offset).filter(r => r.path === pathname));
            if (n === 1) check(pathname + ' opens again without reading its bytes again', uploads.length === 1, String(uploads.length));
          }
          context.off('request', onUpload);
          const modes = unasked ? [['navigate'], ['same-origin'], ['same-origin', 'navigate']] : [['navigate'], ['navigate'], ['navigate']];
          check(pathname + ' checks the host on every open, reuses a 304 and displays a replacement',
            counts[0] === 10 && counts[1] === 10 && counts[2] > 0 && counts[2] !== 10 &&
            requests.every((hits, i) => hits.map(r => r.mode).join() === modes[i].join() &&
              (!i || hits[0].conditional === '"original"')), JSON.stringify({ counts, requests }));
        }
      }

      // The host has a new version of a document Chrome still holds.
      if (nativeStream) {
        const pages = () => page.locator('.pf').count().catch(() => 0);
        const landed = [];
        // The answer can come before the reader has mounted and saved its page.
        const cdp = await context.newCDPSession(page);
        const slow = rate => cdp.send('Emulation.setCPUThrottlingRate', { rate });
        for (let n = 0; n < 4; n++) {
          const address = `${ORIGIN}/open/turned-${n}.pdf`;
          turned.now = false;
          await slow(1);
          await gotoLoose(page, address);
          await readerReady(page);
          await page.keyboard.press(':');
          await page.locator('#pdf2html-palette-input').fill('6');
          await page.keyboard.press('Enter');
          await waitFor(() => page.url().endsWith('#page=6'), 3000);
          await sleep(800);
          await page.goto('about:blank');
          turned.now = true;
          await slow(10);
          await gotoLoose(page, address + '#page=3');
          await waitFor(async () => await pages() === 8 && await readerReady(page), 10000);
          await sleep(300);
          landed.push(new URL(page.url()).hash);
        }
        await cdp.detach();
        check('a new version behind a cached one opens on the page the address asked for',
          landed.every(hash => hash === '#page=3'), landed.join());

        const address = `${ORIGIN}/open/turned-9.pdf`;
        turned.now = false;
        await gotoLoose(page, address);
        await readerReady(page);
        await page.goto('about:blank');
        turned.now = true;
        turned.delay = 700;
        await gotoLoose(page, address);
        await waitFor(() => pages(), 5000);
        await page.evaluate(() => { location.href = '/open/slow.html'; }).catch(() => {});
        await sleep(3500);
        check('checking a cached document never calls the tab back from another page',
          page.url() === `${ORIGIN}/open/slow.html`, page.url());
        turned.delay = 0;
      }

      // The query identifies this PDF. The same path without it returns 404.
      {
        const address = `${ORIGIN}/open/quote.pdf?id=42#page=1`;
        await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN });
        // Hold the library lookup until the user has copied the quote.
        let held;
        await context.route('**/library?view=finder*', route => { held = route; }, { times: 1 });
        let link;
        try {
          await gotoLoose(page, address);
          await readerReady(page);
          const selection = await page.locator('#pf1 .t').first().evaluate(line => {
            getSelection().selectAllChildren(line);
            return getSelection().toString().trim();
          });
          await page.keyboard.press(':');
          await page.locator('#pdf2html-palette-input').fill('yank quote');
          await page.keyboard.press('Enter');
          const quote = await waitFor(() => page.evaluate(async () => {
            const text = await navigator.clipboard.readText();
            return text.startsWith('> ') && text;
          }), 3000);
          link = quote && quote.split('\n').at(-1);
          check('a quote keeps the PDF query while the library is pending',
            held && !!selection && quote && quote.startsWith('> ' + selection) && link === address);
          await page.keyboard.press(':');
          await page.locator('#pdf2html-palette-input').fill('path');
          await page.keyboard.press('Enter');
          check(':path copies the original web address before the library responds',
            await waitFor(() => page.evaluate(async source =>
              await navigator.clipboard.readText() === source, address.split('#')[0]), 3000));
        } finally {
          if (held) await held.continue();
        }
        if (link === address) {
          await page.goto('about:blank');
          await gotoLoose(page, link);
          check('the copied link reopens the source page', await readerReady(page) && page.url() === address);
        }
      }

      // Another site cannot use the bridge: it has no token for its tab.
      {
        const bridge = `chrome-extension://${new URL(worker.url()).host}/bridge.html`;
        const other = await context.newPage();
        await other.goto(`${ORIGIN}/gated/notes.html`);
        const refused = await other.evaluate((src) => new Promise((resolve) => {
          const frame = document.createElement('iframe');
          frame.src = src;
          frame.onload = () => {
            const channel = new MessageChannel();
            channel.port1.onmessage = (e) => resolve(e.data && e.data.ready ? 'accepted' : 'refused');
            frame.contentWindow.postMessage({ pdfv: 'connect', token: 'f'.repeat(48) }, '*', [channel.port2]);
            setTimeout(() => resolve('silent'), 2500);
          };
          frame.onerror = () => resolve('blocked');
          document.body.appendChild(frame);
        }), bridge);
        check('the bridge refuses a page that did not register through the extension', refused !== 'accepted', refused);
        await other.close();
      }

      // The daemon's own address of a document moves to the document's address.
      await gotoLoose(page, `${VIEWER}/r/${openHash}/`);
      const movedHome = await waitFor(() => page.url().startsWith(`${ORIGIN}/open/doc.pdf#page=`), 8000, 50);
      check('a document opened at the daemon\'s address moves to its own address',
        Boolean(movedHome) && Boolean(await waitFor(() => readerHash(page), 8000)), page.url());

      // A cached document whose host cannot be reached: the stored copy.
      await gotoLoose(page, `${ORIGIN}/open/flaky.pdf`);
      const flakyHash = await waitFor(() => readerHash(page), 10000);
      flaky.down = true;
      await gotoLoose(page, `${ORIGIN}/open/flaky.pdf`);
      const stored = await waitFor(() => page.url().startsWith(`${VIEWER}/r/${flakyHash}/`) && page.url().includes('_pdfvw=local'), 10000, 50);
      check('a cached document whose host is unreachable opens from the stored copy',
        Boolean(flakyHash && stored) && await readerReady(page), page.url());
      await gotoLoose(page, `${VIEWER}/r/${flakyHash}/`);
      const back = await waitFor(() => page.url().includes('_pdfvw=local') && page.url().startsWith(VIEWER), 10000, 50);
      check('and from the daemon\'s address it tries its own, then returns to the stored copy',
        Boolean(back) && await readerReady(page), page.url());
      flaky.down = false;

      commits = trackCommits(page);
      await gotoLoose(page, `${ORIGIN}/open/paper/2401.00001v2`);
      const paperHash = await waitFor(() => readerHash(page), 10000);
      check('a PDF with no .pdf in its URL (content type only) is read in place',
        Boolean(paperHash) && await readerReady(page) && page.url().startsWith(`${ORIGIN}/open/paper/2401.00001v2`),
        `url ${page.url()}; commits ${JSON.stringify(commits)}`);
      commits = trackCommits(page);
      // Playwright rejects the navigation when it turns into a download.
      started = Date.now();
      await page.goto(`${ORIGIN}/open/download/7`, { timeout: 8000 }).catch(() => {});
      await sleep(1500);
      check('a PDF sent as an attachment download is left alone',
        originHits(originLog, '/open/download/7', started).length === 1 && commits.length === 0,
        `url ${page.url()}; commits ${JSON.stringify(commits)}`);

      await gotoLoose(page, `${ORIGIN}/login`);

      // Opens a gated URL and reports what the tab went through.
      async function gatedOpen(pathname) {
        errors.length = 0;
        commits = trackCommits(page);
        started = Date.now();
        await gotoLoose(page, `${ORIGIN}${pathname}`);
        const hash = await waitFor(() => readerHash(page), RELAY_BOUND_MS, 20);
        const ready = hash ? await readerReady(page, 15000, 20) : false;
        // The harness's own poll, 20 ms apart: rasters arrive as blob: URLs,
        // which have no resource timing entry.
        const rasterAt = ready ? Date.now() : null;
        await sleep(300);
        // The legacy reader cancels the navigation and fetches its own copy.
        const hits = originHits(originLog, pathname, started).filter(r => nativeStream || r.mode !== 'navigate');
        return {
          hash,
          ready,
          ms: rasterAt ? Math.round(rasterAt - started) : null,
          native: commits.some(isNative),
          hits,
          commits: [...commits],
          detail: `first raster ${rasterAt ? Math.round(rasterAt - started) : '?'} ms after navigation start; `
            + `${errors.length ? `console errors ${JSON.stringify(errors)}; ` : ''}`
            + `commits ${JSON.stringify(commits.map((u, i) => `${commits.times[i] - started} ${u}`))}; `
            + `origin ${describe(originLog, started)}`,
        };
      }
      const sourceOf = (hash) => {
        const dir = hash && path.join(daemon.cache, hash, '_source');
        return dir && fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.pdf')) : [];
      };
      const host = new URL(ORIGIN).host;

      // ----------------------------------------------- gated, host not yet known
      const first = await gatedOpen('/gated/first.pdf');
      timings.gatedNewHost = first.ms;
      check('gated first open on a new host is read in place, never the browser viewer',
        Boolean(first.hash && first.ready) && !first.native && first.commits.length === 1
          && sourceOf(first.hash).includes('Gated Notes.pdf') && errors.length === 0,
        first.detail);
      if (nativeStream) {
        check('one signed-in navigation supplies the original bytes',
          first.hits.length === 1 && first.hits[0].signedIn && first.hits[0].mode === 'navigate' &&
          fs.readFileSync(path.join(daemon.cache, first.hash, '_source', 'Gated Notes.pdf')).equals(GATED_PDF),
          JSON.stringify(first.hits));
        check('a stream gives no reason to classify the entire host as sign-in-only', !gatedHosts().includes(host));
      } else {
        check('the tab supplied the exact signed-in bytes using its own first-party session',
          first.hits.some((r) => r.signedIn && r.mode === 'same-origin') &&
          fs.readFileSync(path.join(daemon.cache, first.hash, '_source', 'Gated Notes.pdf')).equals(GATED_PDF),
          JSON.stringify(first.hits));
        check('the daemon remembers that the host needs the session', gatedHosts().includes(host),
          JSON.stringify(gatedHosts()));
      }

      // ------------------------------------------------ gated, host known
      const known = await gatedOpen('/gated/doc.pdf');
      timings.gatedKnownHost = known.ms;
      check(`gated first open on a known host: reader within ${TARGET_MS} ms, no browser viewer, `
        + 'no cookie-less try',
        Boolean(known.hash && known.ready) && !known.native && known.ms !== null && known.ms < TARGET_MS
          && known.hits.every((r) => r.signedIn) && known.hits.length === 1,
        known.detail);

      await checkDownload(GATED_PDF, ':download saves the exact signed-in PDF bytes');

      const firstParty = await gatedOpen('/gated/first-party.pdf');
      check('a signed-in PDF paints when an extension-origin fetch would stall',
        firstParty.ready && !firstParty.native && firstParty.ms < TARGET_MS
          && firstParty.hits.length === 1 && firstParty.hits[0].signedIn
          && firstParty.hits[0].mode === (nativeStream ? 'navigate' : 'same-origin'),
        firstParty.detail);
      if (!nativeStream) {
        started = Date.now();
        await gotoLoose(page, ORIGIN + '/gated/stalled.pdf');
        const fellBack = await waitFor(() => page.url().includes('/gated/stalled.pdf?_pdfvw=passthrough'),
          8000, 20);
        check('a PDF body that stops arriving falls back within 8 seconds', fellBack, String(Date.now() - started));
      }

      // ------------------------------------------------------------- reopen
      const reopen = await gatedOpen('/gated/doc.pdf');
      timings.gatedReopen = reopen.ms;
      if (nativeStream) {
        const validators = fs.readFileSync(path.join(daemon.cache, known.hash, '_source', 'validators-browser.json'), 'utf8');
        check('gated reopen uses one fresh signed-in response and keeps its validator without the cookie',
          reopen.hash === known.hash && reopen.ready && !reopen.native && reopen.hits.length === 1 &&
          reopen.hits[0].signedIn && reopen.hits[0].mode === 'navigate' && !validators.includes('session=ok') &&
          JSON.parse(validators).headers['If-None-Match'] === '"gated-v1"', reopen.detail);
      } else {
        check('gated reopen conditionally revalidates through the browser session (304)',
          reopen.hash === known.hash && reopen.ready && !reopen.native && reopen.hits.length >= 1 &&
          reopen.hits.every((r) => r.signedIn) &&
          reopen.hits.some((r) => r.conditional === '"gated-v1"' && r.mode === 'same-origin'),
          reopen.detail);
      }

      // ------------------------------------------------ original response
      if (nativeStream) {
        const one = await gatedOpen('/gated/single-use');
        check('a single-use link works without a length header or a second request',
          one.ready && one.hits.length === 1 && one.hits[0].signedIn && one.hits[0].mode === 'navigate' &&
          sourceOf(one.hash).includes('One Use.pdf') && !errors.length, one.detail);
        await checkDownload(PDF, 'single-use download matches the response exactly');
        const first = await gatedOpen('/gated/revision.pdf');
        const count = await page.locator('.pf').count();
        await gotoLoose(page, ORIGIN + '/login');
        const replacement = await gatedOpen('/gated/revision.pdf');
        check('a changed response at the same address refreshes the text and the stored file',
          first.ready && replacement.ready && first.hash === replacement.hash && count === 10 &&
          await page.locator('.pf').count() !== count && replacement.hits.length === 1, replacement.detail);
        await checkDownload(PDF, 'same-address replacement downloads the new bytes');
        const before = entryDirs(daemon.cache).length;
        await gotoLoose(page, ORIGIN + '/open/marked.html');
        await page.locator('p').waitFor();
        await sleep(150);
        check('a plain page cannot activate the stream reader by setting a timing header',
          await page.title() === 'Not a PDF' && !await readerHash(page) && entryDirs(daemon.cache).length === before &&
          !await page.locator('#pdfv-bridge').count());
      }

      // ------------------------------------------------ suspended worker
      // MV3 stops an idle service worker after about 30 s. The tab's own
      // request must wake it in time to claim the open.
      {
        const cdp = await context.newCDPSession(page);
        const extensionWorker = async () => (await cdp.send('Target.getTargets')).targetInfos
          .find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
        const sw = await extensionWorker();
        const stopped = sw && await cdp.send('Target.closeTarget', { targetId: sw.targetId }).then(() => true, () => false);
        const gone = stopped && await waitFor(async () => !(await extensionWorker()), 3000, 20);
        if (!gone) {
          await cdp.detach();
          skip('a suspended service worker wakes for a gated open', 'could not stop the worker through CDP');
        } else {
          const woken = await gatedOpen('/gated/woken.pdf');
          timings.gatedWokenWorker = woken.ms;
          await cdp.detach();
          worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
          check('a suspended service worker wakes for a gated open and claims it',
            Boolean(woken.hash && woken.ready) && !woken.native && woken.hits.length > 0 && woken.hits.every((r) => r.signedIn),
            woken.detail);
        }
      }

      // ------------------------------------------------- slow: holding page
      const slow = await gatedOpen('/gated/slow.pdf');
      timings.gatedSlow = slow.ms;
      check('a transfer longer than the hold still ends in the reader, in the same document',
        Boolean(slow.hash && slow.ready) && !slow.native && slow.commits.length === 1,
        slow.detail);
      // Ten pages: the address follows the page being read.
      await page.evaluate(() => { document.getElementById('pf4').scrollIntoView({ behavior: 'instant', block: 'start' }); });
      const followed = await waitFor(() => /#page=4$/.test(page.url()), 5000, 50);
      check('the address\'s page fragment follows the page being read', Boolean(followed), page.url());
      commits = trackCommits(page);
      await gotoLoose(page, `${ORIGIN}/gated/slow.pdf#page=7`);
      await page.reload().catch(() => {});
      await waitFor(() => readerHash(page), 10000);
      const landedOn = await waitFor(() => page.evaluate(() => {
        const root = document.getElementById('page-container'), pf = document.getElementById('pf7');
        return root && pf && Math.abs(pf.getBoundingClientRect().top - root.getBoundingClientRect().top) < 80;
      }).catch(() => false), 8000, 100);
      check('an address with #page=7 opens on that page', Boolean(landedOn), page.url());

      if (BIG_PDF) {
        const big = await gatedOpen('/gated/big.pdf');
        timings.gatedBig = big.ms;
        const stored = sourceOf(big.hash).length
          && fs.readFileSync(path.join(daemon.cache, big.hash, '_source', sourceOf(big.hash)[0]));
        check(`a ${BIG_MB} MB gated PDF goes through the extension's upload intact`,
          Boolean(big.hash && big.ready && stored) && stored.equals(BIG_PDF), big.detail);
      }

      // --------------------------------------------------- HTML, not a PDF
      {
        const before = entryDirs(daemon.cache).length;
        commits = trackCommits(page);
        started = Date.now();
        await gotoLoose(page, `${ORIGIN}/gated/html.pdf`);
        const landed = await waitFor(() => page.url().startsWith(`${ORIGIN}/gated/html.pdf`), 10000, 50);
        await sleep(500);
        const text = await page.evaluate(() => document.body.innerText).catch(() => '');
        check('a gated URL that answers HTML ends on the site\'s own page, nothing stored',
          Boolean(landed) && /not available/.test(text) && entryDirs(daemon.cache).length === before
            && commits.length === 1 && !(await readerHash(page)),
          `url ${page.url()}; commits ${JSON.stringify(commits)}; origin ${describe(originLog, started)}`);
      }

      // ------------------------------------------- non-PDF page on that host
      {
        commits = trackCommits(page);
        started = Date.now();
        await gotoLoose(page, `${ORIGIN}/gated/notes.html`);
        await sleep(500);
        check('an HTML page on the gated host is untouched',
          page.url() === `${ORIGIN}/gated/notes.html` && commits.length === 1
            && originHits(originLog, '/gated/notes.html', started).length === 1,
          `url ${page.url()}; commits ${JSON.stringify(commits)}`);
      }

      // ---------------------------------------------------- expired session
      {
        await gotoLoose(page, `${ORIGIN}/logout`);
        const before = entryDirs(daemon.cache).length;
        commits = trackCommits(page);
        started = Date.now();
        await gotoLoose(page, `${ORIGIN}/gated/expired.pdf`);
        const landed = await waitFor(() => page.url().startsWith(`${ORIGIN}/sso`), 10000, 50);
        await sleep(1000);
        const text = await page.evaluate(() => document.body.innerText).catch(() => '');
        check('expired session: the tab ends on the site\'s sign-in page, no loop, nothing stored',
          Boolean(landed) && /Sign in/.test(text) && entryDirs(daemon.cache).length === before
            && commits.length === 1 && originHits(originLog, '/gated/expired.pdf', started).length <= 3,
          `url ${page.url()}; commits ${JSON.stringify(commits)}; origin ${describe(originLog, started)}`);
      }

      // A cached rewrite must not override the passthrough allow rule.
      await waitFor(async () => (await dynamicRules(worker))
        .some(r => (r.condition.regexFilter || '').includes('open/doc')), 10000);
      // API requests are not main_frame: use a navigation to exercise DNR.
      let bypassType = '';
      page.once('response', r => { bypassType = r.headers()['content-type'] || ''; });
      await gotoLoose(page, `${ORIGIN}/open/doc.pdf?_pdfvw=passthrough`);
      await sleep(1000);
      check('cached passthrough preserves PDF content type',
        bypassType.includes('application/pdf'), bypassType);

      // --------------------------------------------------------- disabled entry
      const disabled = await fetch(`${DAEMON}/entry/${openHash}/disabled`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ disabled: true }),
      });
      const allowRule = await waitFor(async () => (await dynamicRules(worker))
        .some((r) => r.action.type === 'allow' && r.priority === 4
          && (r.condition.regexFilter || '').includes('open/doc')), 10000);
      commits = trackCommits(page);
      await gotoLoose(page, `${ORIGIN}/open/doc.pdf`);
      await sleep(3000);
      check('disabled entry stays in the native viewer',
        disabled.ok && Boolean(allowRule) && page.url().startsWith(`${ORIGIN}/open/doc.pdf`)
          && !(await readerHash(page)),
        `allow rule ${Boolean(allowRule)}; url ${page.url()}`);
      await fetch(`${DAEMON}/entry/${openHash}/disabled`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ disabled: false }),
      });

      // ----------------------------------------------------------- file:// PDF
      const fileAccess = await worker.evaluate(() => chrome.extension.isAllowedFileSchemeAccess());
      if (!fileAccess) {
        skip('file:// PDF opens the reader',
          'Chromium has not granted this unpacked extension file access ("Allow access to file URLs" is off)');
      } else {
        const local = path.join(tmp, 'files', 'Local Notes ø.pdf');
        fs.mkdirSync(path.dirname(local));
        fs.copyFileSync(path.join(REPO, 'test/fixtures/basic_text.pdf'), local);
        const fileUrl = require('url').pathToFileURL(local).href;
        const html = path.join(tmp, 'files', 'Notes.html');
        fs.writeFileSync(html, '<html style="height:100%;width:100%"><title>Notes</title><p>Ordinary file</p></html>');
        const htmlUrl = require('url').pathToFileURL(html).href;
        await page.goto(htmlUrl);
        check('a local HTML document with the PDF wrapper style stays intact',
          page.url() === htmlUrl && await page.title() === 'Notes' &&
          await page.locator('p').textContent() === 'Ordinary file' && !await readerHash(page));
        await gotoLoose(page, fileUrl);
        let fileHash = await waitFor(() => readerHash(page), 10000);
        const fileReady = fileHash ? await readerReady(page) : false;
        check('file:// PDF is read in place at its file address',
          Boolean(fileReady) && page.url() === `${fileUrl}#page=1`, `${fileUrl} → ${page.url()}`);

        check('file:// reader paints at display resolution through the bridge', await page.evaluate(() => {
          const image = document.querySelector('#pf1 img.bi');
          return image?.complete && image.currentSrc.startsWith('blob:') &&
            image.naturalWidth >= Math.round(image.closest(".pf").getBoundingClientRect().width * devicePixelRatio);
        }));

        await checkDownload(PDF, ':download saves the exact local PDF bytes');

        const display = await context.newCDPSession(page);
        await display.send('Emulation.setDeviceMetricsOverride',
          { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
        await page.keyboard.press(':');
        await page.locator('#pdf2html-palette-input').fill('zoom 8');
        await page.keyboard.press('Enter');
        const tiled = await waitFor(() => page.evaluate(() => {
          const tiles = [...document.querySelectorAll('#pf1 .pdf2html-raster-tile')];
          return tiles.length && tiles.every(img => img.complete && img.naturalWidth > 1 &&
            img.currentSrc.startsWith('blob:'));
        }), 10000);
        check('file:// at high zoom paints decoded tiles through the extension', Boolean(tiled));
        // Exercise the shortcut from a different view. Two immediate clicks
        // on one URL can be coalesced before Chrome sends the second request.
        await checkDownload(PDF, 'Command-S saves the exact local PDF bytes at high zoom', 'Meta+s');
        await page.keyboard.press('Meta+0');
        await display.send('Emulation.clearDeviceMetricsOverride');
        await display.detach();

        const localRequests = [];
        const trackLocal = (request) => {
          if (request.url().includes('/local-file/')) localRequests.push(request.url());
        };
        context.on('request', trackLocal);
        const beforeStat = fs.statSync(local);
        const replacement = local + '.replacement';
        fs.writeFileSync(replacement, GATED_PDF);
        fs.utimesSync(replacement, beforeStat.atime, beforeStat.mtime);
        fs.renameSync(replacement, local);
        const changedHash = await waitFor(async () => {
          const current = await readerHash(page);
          return current && current !== fileHash ? current : null;
        }, 10000, 100);
        check('an open file:// reader shows new pages after atomic replacement preserving modification time',
          Boolean(changedHash) && await readerReady(page) && page.url().startsWith(fileUrl) && await page.locator('.pf').count() === 10,
          `old ${fileHash}; new ${changedHash}; checks ${JSON.stringify(localRequests)}`);
        context.off('request', trackLocal);
        await checkDownload(GATED_PDF, 'Command-S saves the replacement PDF, including its new bytes', 'Meta+s');
        await gotoLoose(page, fileUrl);
        const refreshedHash = await waitFor(async () => {
          const current = await readerHash(page);
          return current && current !== fileHash ? current : null;
        }, 10000, 100);
        check('reopening file:// uses the changed local revision', Boolean(refreshedHash) && await readerReady(page),
          `old ${fileHash}; new ${refreshedHash}`);
        fileHash = refreshedHash || fileHash;

        // Leave immediately after a jump. The tab's storage can otherwise
        // make the next visit look right even with the old page still in
        // the daemon, which would prepare the wrong text and image.
        const changedPage = page.evaluate(() => new Promise(resolve => {
          document.addEventListener('pdf2html-page-change', function changed(event) {
            if (event.detail?.page !== 8) return;
            document.removeEventListener('pdf2html-page-change', changed);
            resolve(true);
          });
          setTimeout(() => resolve(false), 5000);
        }));
        await page.keyboard.press(':');
        await page.locator('#pdf2html-palette-input').fill('8');
        await page.keyboard.press('Enter');
        const jumped = await changedPage;
        await page.goto('about:blank');
        const saved = await waitFor(async () => {
          const snapshot = await (await fetch(`${DAEMON}/entry/${fileHash}/state`)).json();
          return snapshot.position?.value?.page === 8;
        }, 3000, 25);
        await gotoLoose(page, fileUrl);
        const restored = await waitFor(() => page.evaluate(() => {
          const image = document.querySelector('#pf8 img.bi');
          if (!image?.complete || image.naturalWidth <= 1) return false;
          const frame = image.closest('.pf').getBoundingClientRect();
          return frame.top < 30 && frame.bottom > 50;
        }).catch(() => false), 6000);
        check('leaving after a jump saves the page to the daemon and reopens it sharply',
          jumped && saved && restored, JSON.stringify({ jumped, saved, restored }));

        await page.goto('about:blank');
        await gotoLoose(page, fileUrl + '#page=7');
        const explicitPageReady = () => waitFor(() => page.evaluate(() => {
          const frame = document.querySelector('#pf7');
          const image = frame?.querySelector('img.bi');
          if (!image?.complete || image.naturalWidth <= 1 || !frame.querySelector('.t')) return false;
          const r = frame.getBoundingClientRect();
          return location.hash === '#page=7' && r.top < 30 && r.bottom > 50 &&
            image.naturalWidth >= Math.round(r.width * devicePixelRatio);
        }).catch(() => false), 6000);
        const explicit = await explicitPageReady();
        await page.reload({ waitUntil: 'commit' });
        const reloaded = await explicitPageReady();
        check('an explicit local page beats the saved page and survives reload',
          explicit && reloaded, JSON.stringify({ explicit, reloaded, url: page.url() }));

        // No rule can apply to a local file: the page script asks the daemon
        // and hands a disabled one to the browser's viewer.
        const off = fileHash && await fetch(`${DAEMON}/entry/${fileHash}/disabled`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ disabled: true }),
        });
        await gotoLoose(page, fileUrl);
        const nativeFile = await waitFor(() => isNative(page.url()), 8000, 50);
        await sleep(500);
        check('disabled local file ends in the native viewer',
          Boolean(off && off.ok && nativeFile) && page.url().startsWith(fileUrl) && !(await readerHash(page)),
          `url ${page.url()}`);
      }

      if (nativeStream) await checkEarlyPaper(context, daemon.cache);
      await checkOpener(context, tmp);

      // ----------------------------------------------------------- daemon down
      {
        await gotoLoose(page, `${ORIGIN}/login`);
        await stopDaemon();
        // At once, before the worker's poll has noticed: the tab is put back.
        commits = trackCommits(page);
        await gotoLoose(page, `${ORIGIN}/open/doc.pdf`);
        const back = await waitFor(() => page.url().startsWith(`${ORIGIN}/open/doc.pdf`), 10000, 50);
        await sleep(500);
        check('daemon down: an open PDF ends in the browser viewer at its own URL, not an error page',
          Boolean(back) && page.url().startsWith(`${ORIGIN}/open/doc.pdf`)
            && Boolean(await waitFor(() => shownNatively(page), 16000)),
          `url ${page.url()}; commits ${JSON.stringify(commits)}`);
        // Now the worker knows: no error page in between at all.
        commits = trackCommits(page);
        await gotoLoose(page, `${ORIGIN}/gated/new.pdf`);
        await sleep(1500);
        check('daemon down: a gated PDF opens natively with no error page in between',
          page.url().startsWith(`${ORIGIN}/gated/new.pdf`) && commits.length === 1
            && !commits.some((u) => u.startsWith('chrome-error:')),
          `url ${page.url()}; commits ${JSON.stringify(commits)}`);

        daemon = await startDaemon(tmp);
        const recovered = await waitFor(async () => {
          const rules = await worker.evaluate(() => chrome.declarativeNetRequest.getSessionRules());
          return rules.length === 0;
        }, 15000, 200);
        commits = trackCommits(page);
        await gotoLoose(page, `${ORIGIN}/gated/doc.pdf`);
        const resumed = await waitFor(() => readerHash(page), 10000);
        check('daemon back: PDFs are read in place again', Boolean(recovered && resumed),
          `url ${page.url()}; commits ${JSON.stringify(commits)}`);
      }
      await checkComingBack(context, worker, tmp, { cache: daemon.cache, restart: async (during) => {
        await stopDaemon();
        await during();
        daemon = await startDaemon(tmp);
      } });
    } finally {
      await context.close();
    }
  } catch (error) {
    check('harness', false, error.stack || String(error));
  } finally {
    for (const step of cleanup.reverse()) {
      try { await step(); } catch (_) {}
    }
    if (process.env.PDFV_VERIFY_KEEP) console.log(`kept ${tmp}`);
    else fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`timings (ms, navigation start → first raster): ${JSON.stringify(timings)}; `
    + `load ${os.loadavg().map((l) => l.toFixed(1)).join(' ')}`);
  const failed = results.filter((ok) => !ok).length;
  console.log(failed ? `FAIL ${failed} of ${results.length} checks` : `PASS all ${results.length} checks`);
  process.exit(failed ? 1 : 0);
}

main();
