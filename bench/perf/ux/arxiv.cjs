'use strict';
const { session, pause } = require('./session.cjs');
const path = require('node:path'),
  fs = require('node:fs');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
// Live traffic is explicit. Never check the URLs or fetch fixtures before the run.
const [, , , , input, output, flag, corpus, mbps = '110', rtt = '35'] = process.argv;
const live = flag === '--live';
if (!input || !output || !(live ? process.argv.length === 7 : flag === '--replay' && corpus && process.argv.length <= 10))
  throw Error('arxiv.cjs VIEWER VIMIUM PAPERS.json OUT.jsonl (--live | --replay FIXTURES [Mbps [latency_ms]])');
const plan = JSON.parse(fs.readFileSync(input, 'utf8'));
assert(Array.isArray(plan) && plan.length > 0 && plan.length <= 24, 'use a small sample');
const seen = new Set();
for (const entry of plan) {
  assert(typeof entry.paper === 'string' && /^\d{4}\.\d{4,5}(?:v[1-9]\d*)?$/.test(entry.paper));
  const id = entry.paper.split('v')[0];
  assert(!seen.has(id), 'a paper can appear only once');
  seen.add(id);
  assert(Number.isInteger(entry.page) && entry.page >= 1 && (!entry.plain || entry.page === 1));
}
// A single link budget covers the original response and all supplementary
// requests. Reserve one chunk at a time so concurrent responses take turns.
function replayOrigin() {
  const delays = { shared: true, mbps: Number(mbps), rtt: Number(rtt) };
  assert(Number.isFinite(delays.mbps) && delays.mbps > 0, 'expected a positive link speed');
  assert(Number.isFinite(delays.rtt) && delays.rtt >= 0, 'expected a nonnegative latency');
  let available = 0;
  async function serve(req, res, docs) {
    const range = req.headers.range;
    const version = (name) => name.includes('v') ? name : name + 'v1';
    const doc = docs.find(({ name }) => req.url === '/pdf/' + (range ? version(name) : name));
    if (!doc || req.method !== 'GET') return res.writeHead(404).end();
    let body = doc.pdf;
    const headers = {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="' + version(doc.name) + '.pdf"',
      'Cache-Control': 'no-store',
      'Last-Modified': 'Mon, 23 Jan 2023 02:47:44 GMT',
      'Accept-Ranges': 'bytes',
      ETag: '"' + doc.sha256 + '"',
    };
    if (range) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (req.headers.cookie || req.headers.referer) return res.writeHead(400).end();
      if (!match || +match[1] > +match[2] || +match[2] >= body.length) return res.writeHead(416).end();
      headers['Content-Range'] = 'bytes ' + match[1] + '-' + match[2] + '/' + body.length;
      body = body.subarray(+match[1], +match[2] + 1);
    }
    await pause(delays.rtt);
    if (res.destroyed) return;
    res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': body.length });
    res.flushHeaders();
    const size = 110000;
    for (let start = 0; start < body.length; start += size) {
      const chunk = body.subarray(start, start + size);
      const now = performance.now();
      available = Math.max(now, available) + chunk.length * 8 / (1000 * delays.mbps);
      await pause(Math.ceil(available - now));
      if (res.destroyed) return;
      res.write(chunk);
    }
    res.end();
  }
  function configure(viewer, url) {
    // Only the throwaway extension sees a different origin.
    const file = path.join(viewer, 'arxiv.js');
    if (!fs.existsSync(file)) return; // Comparison against an older release.
    const code = fs.readFileSync(file, 'utf8');
    const updated = code.replace("'https://arxiv.org/pdf/'", "'" + url + "/pdf/'");
    assert.notEqual(updated, code, 'missing arXiv origin in the scratch extension');
    fs.writeFileSync(file, updated);
  }
  return { corpus, delays, serve, configure };
}
let stage = 'start';
function observe() {
  if (!/^https?:$/.test(location.protocol) || self !== top) return;
  const id = 'pf' + Number(location.hash.match(/page=(\d+)/)?.[1] || '1').toString(16);
  const info = (window[Symbol.for('open-pdf')] = {
    dt: performance.timeOrigin,
    window: [innerWidth, innerHeight, devicePixelRatio],
    gaps: [],
    long: [],
    times: {},
    wall: {},
  });
  const mark = (k) => (info.times[k] ??= performance.now());
  mark('init');
  // Observe a render opportunity after the ready frame, never a shell or a placeholder.
  const msg = new MessageChannel();
  let last,
    signalled = false;
  msg.port1.onmessage = ({ data }) => {
    mark(data);
    info.wall[data] ??= Date.now();
  };
  addEventListener(
    'pdf2html-raster-ready',
    (e) => {
      if (e.target?.closest?.('#' + id)) mark('raster');
    },
    true,
  );
  addEventListener(
    'keydown',
    (e) => {
      if (e.isTrusted && e.key == 'j') mark('press');
    },
    true,
  );
  new PerformanceObserver((list) => {
    for (let t of list.getEntries()) if (info.long.length < 24) info.long.push([t.startTime, t.duration]);
  }).observe({ type: 'longtask', buffered: true });
  function frame(t) {
    const now = performance.now();
    if (last && now - last > 50 && info.gaps.length < 25) info.gaps.push([last, now - last]);
    last = now;
    if (document.getElementById('pdfv-opening')) mark('overlay');
    const root = document.getElementById('page-container'),
      pf = document.getElementById(id);
    if (root && pf) {
      mark('shell');
      if (!pf.hasAttribute('data-reader-pending')) mark('landingText');
      if (document.documentElement.dataset.readerText === 'complete') mark('text');
      const ready = document.getElementById('pdf2html-pageno-current');
      if (ready) mark('controls');
      // A full-resolution text preview can precede a very large figure.
      // Time it separately. Only the final page counts toward the target.
      const complete = pf.dataset.pdf2htmlRasterState === 'ready';
      const preview = !complete && !info.previewWidth && pf.querySelector('img[data-reader-preview]');
      if (!signalled && ready && !pf.hasAttribute('data-reader-pending') && (complete || preview)
          && pf.querySelector('.t') && document.visibilityState === 'visible') {
        let img = preview || pf.querySelector('img.bi[data-reader-raster]');
        let r = pf.getBoundingClientRect();
        if (
          img &&
          img.complete &&
          r.width &&
          Math.abs(r.top) < 24 &&
          r.bottom > 0 &&
          r.top < innerHeight &&
          img.naturalWidth >= Math.round(r.width * devicePixelRatio) - 1
        ) {
          const b = img.getBoundingClientRect();
          if (
            Math.abs(b.width - r.width) < 2 &&
            Math.abs(b.height - r.height) < 2 &&
            Math.abs(b.top - r.top) < 2 &&
            Math.abs(b.left - r.left) < 2 &&
            document.elementsFromPoint(innerWidth / 2, Math.min(100, r.bottom / 2)).includes(pf)
          ) {
            if (preview && document.querySelector('.pdf2html-loading-figures')
              && !document.getElementById('pdfv-opening')) {
              info.previewWidth = img.naturalWidth;
              msg.port2.postMessage('reading');
            } else if (complete && !document.getElementById('pdfv-opening')) {
              mark('sharp');
              info.natural = [img.naturalWidth, img.naturalHeight];
              info.scale = Number(root.style.getPropertyValue('--pdf2html-zoom'));
              info.pages = root.querySelectorAll('.pf').length;
              signalled = true;
              info.top = root.scrollTop;
              msg.port2.postMessage('painted');
            }
          }
        }
      }
      if (info.times.press && root.scrollTop > info.top + 1) mark('scrolled');
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
async function execute({ page, context, scratch, log, daemon, publicOrigin, docs }) {
  const cache = path.join(scratch, 'cache');
  let current;
  const digest = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const mobile =
    process.platform === 'darwin' && fs.existsSync(process.env.HOME + '/repos/Interface/tools/voice_activity.py');
  function allowed() {
    if (!mobile) return true;
    const q = JSON.parse(
      execFileSync('python3', ['-B', process.env.HOME + '/repos/Interface/tools/voice_activity.py'], {
        encoding: 'utf8',
      }),
    );
    return q.mode === 'off' || q.idle_s >= 45;
  }
  context.on('request', (req) => {
    const u = new URL(req.url()),
      s = current;
    if (!s) return;
    const type = req.headers().range
      ? 'suffix'
      : req.isNavigationRequest() && u.href.split('#')[0] === s.addr
        ? 'navigation'
        : u.port != daemon.port
          ? null
          : u.pathname === '/extension/landing'
            ? 'landing'
            : u.pathname === '/extension/stream'
              ? 'stream'
              : u.pathname.includes('/p/' + s.page + '/')
                ? 'raster'
                : u.pathname.includes('/text/')
                  ? 'text'
                  : u.pathname.startsWith('/extension/')
                    ? 'other'
                    : null;
    if (!type || (s.io.some((k) => k.type === type) && !['navigation', 'suffix', 'landing'].includes(type)))
      return;
    const note = { type, start: Date.now() - s.t };
    if (type === 'suffix') note.range = req.headers().range;
    s.io.push(note);
    req
      .response()
      .then(async (r) => {
        if (!r) return;
        note.headers = Date.now() - s.t;
        note.status = r.status();
        const h = r.headers();
        if (type === 'navigation') {
          note.mime = h['content-type'];
          note.ranges = h['accept-ranges'];
          note.gzip = h['content-encoding'];
          note.length = Number(h['content-length']) || null;
          note.validator = !!(h['etag'] || h['last-modified']);
        }
        await r.finished();
        note.done = Date.now() - s.t;
      })
      .catch(() => {});
  });
  const required = (k) =>
    page.waitForFunction((name) => window[Symbol.for('open-pdf')]?.times[name], k, { timeout: 30000 });
  let last = 0;
  for (const [index, spec] of plan.entries()) {
    const { paper, page: n } = spec;
    stage = paper;
    await page.goto('about:blank');
    if (live) await pause(Math.max(0, 16000 - (Date.now() - last)));
    while (!allowed()) await pause(5000);
    const addr = (live ? 'https://arxiv.org' : publicOrigin.url) + '/pdf/' + paper;
    const h = digest(addr.split('://')[1]).slice(0, 16),
      folder = path.join(cache, h);
    assert(!fs.existsSync(folder), 'document already in viewer cache');
    const target = spec.plain ? addr : addr + '#page=' + n;
    const r = { ...spec, index, live, io: [], empty: true };
    const t = (last = Date.now());
    r.start = t;
    current = { addr, t, page: n, io: r.io };
    try {
      const nav = await page.goto(target, { waitUntil: 'commit', timeout: 30000 }).catch((e) => {
        if (!/interrupted|ERR_ABORTED/.test(e.message)) throw e;
      });
      r.commit = Date.now() - t;
      if (nav && nav.status() >= 400) throw Error('HTTP ' + nav.status());
      await required('painted');
      r.observed = Date.now() - t;
      r.sent = Date.now() - t;
      await page.keyboard.press('j');
      await required('scrolled');
      r.responsive = Date.now() - t;
      r.obs = await page.evaluate((n) => {
        const info = window[Symbol.for('open-pdf')],
          nav = performance.getEntriesByType('navigation')[0];
        const pf = document.getElementById('pf' + n.toString(16));
        const fields = [
          'responseStart',
          'responseEnd',
          'transferSize',
          'encodedBodySize',
          'redirectEnd',
          'domainLookupEnd',
          'connectEnd',
          'requestStart',
        ];
        return {
          ...info,
          match: location.hash === '#page=' + n,
          active: document.visibilityState,
          at: document.elementsFromPoint(innerWidth / 2, 100).includes(pf),
          lines: pf.querySelectorAll('.t').length,
          nav: Object.fromEntries(fields.map((k) => [k, nav?.[k]])),
        };
      }, n);
      const m = r.obs;
      // A sleeping Mac can pause the renderer's monotonic clock. Record
      // both clocks in the same callback, retaining the longer interval
      // if they disagree by more than wall time's rounding precision.
      const elapsed = (event) => {
        const high = Math.round((m.dt - t + m.times[event]) * 10) / 10;
        const wall = m.wall[event] - t;
        assert(Number.isFinite(wall) && high > 0, 'missing paint timestamp');
        return wall > high + 2 ? wall : high;
      };
      r.paint = elapsed('painted');
      if (m.times.reading) r.reading = elapsed('reading');
      assert(m.match && m.at && m.active === 'visible' && m.pages >= n, 'page mismatch');
      assert(new URL(page.url()).href.split('#')[0] === addr, 'address changed');
      assert(m.lines > 0, 'no selectable text on landing page');
      // Select an actual line after a trusted Vimium keypress, then verify it again after handoff.
      r.selection = await page.evaluate((n) => {
        let pf = document.getElementById('pf' + n.toString(16)),
          node = [...pf.querySelectorAll('.t')].find((l) => l.innerText.trim().length >= 3);
        const range = document.createRange();
        range.selectNodeContents(node);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        const snap = (window[Symbol.for('test-open-selection')] = {
          text: getSelection().toString(),
          node,
          pf,
          img: pf.querySelector('img.bi'),
          top: document.getElementById('page-container').scrollTop,
        });
        return {
          count: snap.text.trim().length,
          top: snap.top,
          links: pf.querySelectorAll('a.l').length,
          remaining: document.querySelectorAll('embed,object').length,
        };
      }, n);
      const src = path.join(folder, '_source');
      while (!fs.existsSync(src) || !fs.readdirSync(src).some((k) => k.endsWith('.pdf'))) {
        assert(Date.now() - t < 60000, 'source still missing after a minute');
        await pause(15);
      }
      r.stored = Date.now() - t;
      await page.waitForFunction(
        () =>
          document.documentElement.dataset.readerText === 'complete' && !document.querySelector('embed,object'),
        null,
        { timeout: 30000 },
      );
      r.full = Date.now() - t;
      r.after = await page.evaluate(() => {
        const { text, node, pf, img, top } = window[Symbol.for('test-open-selection')];
        return {
          selection: text === getSelection().toString(),
          alive: node.isConnected && pf.isConnected,
          lines: pf.querySelectorAll('.t').length,
          links: pf.querySelectorAll('a.l').length,
          pixels: img === pf.querySelector('img.bi'),
          top: Math.abs(document.getElementById('page-container').scrollTop - top),
        };
      });
      const pdf = path.join(
        src,
        fs.readdirSync(src).find((k) => k.endsWith('.pdf')),
      );
      const b = fs.readFileSync(pdf);
      r.bytes = b.length;
      r.sha = digest(b);
      if (!live) assert.equal(r.sha, docs[index].sha256, 'stored PDF differs from the fixture');
      r.linearized = b.subarray(0, 1024).includes('/Linearized');
      const first = r.io.find((event) => event.type === 'navigation');
      assert(first && first.status === 200 && first.mime === 'application/pdf', 'no fresh PDF response');
      if (first.length && !first.gzip) assert.equal(first.length, b.length);
      assert(r.after.pixels, 'visible image replaced');
      await pause(80);
      assert(
        r.selection.count && r.after.selection && r.after.alive && r.after.lines === m.lines && r.after.top <= 2,
        'unstable handoff',
      );
    } catch (e) {
      r.failure = String(e.message || e)
        .split('\n')[0]
        .slice(0, 160);
      r.elapsed = Date.now() - t;
      r.state = await page.evaluate(() => window[Symbol.for('open-pdf')]?.times).catch(() => null);
    }
    current = null;
    log(r);
    // Leave a quiet interval for every request, including the optional ranges.
    if (r.failure || !(r.paint < 1000)) process.exitCode = 1;
    last += 16000 * r.io.filter((k) => k.type === 'suffix').length;
    console.log(
      index,
      paper,
      'response',
      r.io[0]?.headers,
      'stream',
      r.io.find((a) => a.type === 'stream')?.start,
      'landing',
      r.io.find((i) => i.type === 'landing')?.headers,
      'text preview',
      r.reading,
      'paint',
      r.paint,
      'stored',
      r.stored,
      'ms',
      'scroll',
      r.responsive,
      'MB',
      r.bytes ? (r.bytes / 1e6).toFixed(2) : null,
      r.failure || (r.paint < 1000 ? 'ok' : 'over target'),
    );
    if (r.io.some((x) => [403, 429].includes(x.status))) {
      process.exitCode = 1;
      break;
    }
  }
}
session({ observe, execute, current: () => stage, sample: plan, replay: live ? null : replayOrigin() }).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
