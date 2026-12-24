#!/usr/bin/env node
// One block of paired benchmarks. This driver lives outside the builds under
// test, and uses only real navigations, trusted keys and public reader state.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const { session, pause } = require('./session.cjs');
let page, scratch, block, viewport, log;

// Every sample ends on the page clock, in a task following the rendering
// opportunity in which the DOM, raster dimensions and requested action agree.
// No CDP round trip or fixed extra animation frame is added to the endpoint.
function observe() {
  if (window !== top || !/^(file|https?):/.test(location.protocol)) return;
  const state = window[Symbol.for('pdfv-trial')] = {
    epoch: performance.timeOrigin, opened: {}, trace: {}, keys: [], pending: null,
  };
  const trace = state.trace;
  const mark = name => { trace[name] ??= performance.now(); };
  addEventListener('keydown', e => {
    if (e.isTrusted) state.keys.push([e.key, e.timeStamp, performance.now()]);
  }, true);
  const channel = new MessageChannel();
  const afterFrame = [];
  channel.port1.onmessage = () => {
    const now = performance.now();
    for (const finish of afterFrame.splice(0)) finish(now);
  };
  function pageFor(n) { return document.getElementById('pf' + n.toString(16)); }
  const sharp = pf => {
    if (!pf || pf.dataset.pdf2htmlRasterState !== 'ready') return false;
    const rect = pf.getBoundingClientRect();
    const img = pf.querySelector('img.bi[data-reader-raster]');
    if (!img || !img.complete || img.naturalWidth < Math.round(rect.width * devicePixelRatio) - 1) return false;
    const ir = img.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < innerHeight && Math.abs(ir.width - rect.width) < 2 &&
      Math.abs(ir.height - rect.height) < 2 && Math.abs(ir.top - rect.top) < 2 && Math.abs(ir.left - rect.left) < 2;
  };
  function frame() {
    const root = document.getElementById('page-container');
    if (!root) return;
    mark('shell');
    if (!document.getElementById('pdf2html-pageno-current')) return;
    mark('controls');
    const zoom = Number(root.style.getPropertyValue('--pdf2html-zoom'));
    if (!zoom) return;
    const at = document.elementsFromPoint(innerWidth / 2, 100).find(el => el.classList.contains('pf'));
    const n = at && parseInt(at.id.slice(2), 16);
    if (n && !state.opened[n] && sharp(at) && at.querySelector('.t')) {
      const top = at.getBoundingClientRect().top;
      if (Math.abs(top - 8) < 12) afterFrame.push(now => { state.opened[n] ??= now; });
    }
    if (!state.text && document.documentElement.dataset.readerText === 'complete' &&
        !document.querySelector('.pf[data-reader-pending]') && root.lastElementChild?.querySelector('.t')) {
      afterFrame.push(now => { state.text ??= now; });
    }
    const action = state.pending;
    if (!action || action.end) return;
    const target = pageFor(action.n);
    if (action.kind === 'scroll') {
      if (Math.abs(root.scrollTop - action.top) > 0.8) return;
    } else if (action.kind === 'jump') {
      if (!target || Math.abs(target.getBoundingClientRect().top - 8) > 1) return;
    } else if (action.kind === 'find') {
      const counter = document.getElementById('pdf2html-search-count');
      const match = target?.querySelectorAll('.t')[1];
      if (!counter?.textContent || !match?.textContent.includes(action.word)) return;
      const rect = match.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > innerHeight) return;
    } else if (action.kind === 'zoom') {
      if (Math.abs(zoom - action.zoom) > .0001) return;
    }
    if (!action.changed) action.changed = performance.now();
    if (!sharp(target)) return;
    // Require every additional page visible by at least 20 CSS pixels.
    for (const k of [action.n - 1, action.n + 1, action.n + 2]) {
      const pf = pageFor(k);
      if (pf) {
        const r = pf.getBoundingClientRect();
        if (r.top < innerHeight - 20 && r.bottom > 20 && !sharp(pf)) return;
      }
    }
    const endTop = root.scrollTop;
    afterFrame.push(now => { action.end ??= now; action.endTop = endTop; });
  }
  function loop() {
    frame();
    if (afterFrame.length) channel.port2.postMessage(null);
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
}

let stage = '';
const key = k => page.keyboard.press(k);
const state = () => page.evaluate(() => window[Symbol.for('pdfv-trial')]);
async function go(url) {
  await page.goto(url, {waitUntil: 'commit'}).catch(e => {
    if (!/ERR_ABORTED|interrupted/.test(e.message)) throw e;
  });
}
async function opened(url, n = 1) {
  await page.waitForFunction(([u, k]) => location.href.split('#')[0] === u &&
    window[Symbol.for('pdfv-trial')]?.opened[k], [url, n]);
  return state();
}
async function allText(doc) {
  await page.waitForFunction(() => window[Symbol.for('pdfv-trial')]?.text);
  const result = await page.evaluate(() => {
    const pages = [...document.querySelectorAll('#page-container .pf')];
    return [pages.length, pages.every(pf => !!pf.querySelector('.t'))];
  });
  assert.deepEqual(result, [doc.pages, true]);
  return state();
}
async function palette(s) {
  await key(':');
  await page.locator('#pdf2html-palette-input').fill(s);
}
async function action(mode, spec, k, trace, pre = null) {
  const before = await page.evaluate(spec => {
    const s = window[Symbol.for('pdfv-trial')];
    const root = document.getElementById('page-container');
    if (spec.kind === 'scroll') spec.top = root.scrollTop + root.clientHeight / 2;
    s.pending = spec;
    return { keys: s.keys.length, epoch: performance.timeOrigin };
  }, spec);
  if (pre) await pre();
  const start = Date.now();
  await key(k);
  await page.waitForFunction(() => window[Symbol.for('pdfv-trial')]?.pending?.end);
  const r = await state();
  trace[mode] = { ...r.pending, inputs: r.keys.slice(before.keys), sent: start - before.epoch };
  const elapsed = r.epoch + r.pending.end - start;
  assert(elapsed > 0);
  return elapsed;
}

async function trial(doc, i, server) {
  const load = os.loadavg(), ms = {}, trace = {};
  const file = path.join(scratch, 'local-' + i + '-' + doc.name + '.pdf');
  fs.writeFileSync(file, Buffer.concat([doc.pdf, Buffer.from('\n% copy ' + i + '\n')]));
  fs.utimesSync(file, 1000, 1000);
  const local = pathToFileURL(file).href;
  await go('about:blank');
  stage = 'cold';
  await go(local);
  const initial = await opened(local);
  trace.cold = initial.trace;
  ms.cold = initial.opened[1];
  stage = 'text';
  const complete = await allText(doc);
  ms.text = complete.text;
  assert.equal(await page.evaluate(() => devicePixelRatio), 2);
  const zoom = await page.evaluate(() => Number(document.getElementById('page-container').style.getPropertyValue('--pdf2html-zoom')));
  assert(Math.abs(zoom - Math.min(4/3, .85 * viewport.width / doc.width)) < .01);
  await pause(200);

  stage = 'scroll';
  ms.scroll = await action('scroll', { kind: 'scroll', n: 1 }, 'd', trace);
  stage = 'jump';
  const n = Math.round(doc.pages * (.35 + (i % 5) * .05));
  await palette(String(n));
  await pause(80);
  ms.jump = await action('jump', { kind: 'jump', n }, 'Enter', trace);
  // Commit the normal debounced position. Reopen without any page fragment.
  await pause(560);
  await go('about:blank');
  stage = 'resume';
  await go(local);
  const resumed = await opened(local, n);
  ms.resume = resumed.opened[n];
  trace.resume = resumed.trace;
  await allText(doc);
  await pause(210);

  stage = 'zoom';
  const step = (z, factor) => Math.round(1000 * z * factor) / 1000;
  const plus = step(zoom, 1/.9);
  ms.zoom = await action('zoom', { kind:'zoom', n, zoom:plus }, 'Meta+=', trace);
  await pause(210);
  stage = 'burst';
  let minus = plus;
  for (let j = 0; j < 4; ++j) minus = step(minus, .9);
  ms.burst = await action('burst', { kind:'zoom', n, zoom:minus }, 'Meta+-', trace, async () => {
    const start = Date.now();
    for (let j = 0; j < 3; ++j) {
      await key('Meta+-');
      await pause(Math.max(0, start + 60 * (j + 1) - Date.now()));
    }
  });
  await key('Meta+0');
  await pause(300);

  stage = 'find';
  const dest = Math.floor(doc.pages * .86);
  const word = 'transect' + String(dest).padStart(4,'0') + 'north';
  await key('Meta+k');
  await page.locator('#pdf2html-finder-input').fill(word);
  await page.locator('.pdf2html-finder-row.active[data-kind="find"]').waitFor();
  await pause(80);
  ms.find = await action('find', { kind:'find', n:dest, word }, 'Enter', trace);
  await key('Escape');
  // Leave a page-top destination for the page-top switch test on both
  // readers. The task suite separately exercises within-page positions.
  await palette(String(dest));
  await key('Enter');
  await pause(570);

  stage = 'web';
  const web = server.url + '/' + i + '/' + doc.name + '.pdf';
  const offset = server.events.length;
  await go('about:blank');
  await go(web);
  const remote = await opened(web);
  ms.web = remote.opened[1];
  trace.web = { ...remote.trace, requests: server.events.slice(offset) };
  if (server.gated) assert(trace.web.requests.some(e => e.signed));
  await allText(doc);
  await pause(200);

  stage = 'switch';
  await key('Meta+p');
  await page.locator('.pdf2html-finder-row.active[data-kind="doc"]').waitFor();
  await pause(100);
  const start = Date.now();
  await key('Enter');
  const switched = await opened(local, dest);
  trace.switch = { ...switched.trace, navigation: switched.epoch - start };
  ms.switch = switched.epoch + switched.opened[dest] - start;
  assert(ms.switch > 0);
  for (const k in ms) ms[k] = Math.round(ms[k] * 10) / 10;
  const row = { trial:i, doc:doc.name, block, gated:server.gated, load, at:Date.now(), ms, trace };
  log(row);
  console.log(i, doc.name, JSON.stringify(ms));
}
async function main(env) {
  ({ page, scratch, block, viewport, log } = env);
  const { count, docs, publicOrigin, signedOrigin } = env;
  // Warm both extensions and worker processes once. Use a separate URL.
  const setup = signedOrigin.url + '/900000/report.pdf';
  stage = 'warmup';
  await go(setup);
  await opened(setup);
  await allText(docs[0]);
  await pause(300);
  for (let t = 0; t < count; ++t) {
    const i = block * 1000 + t;
    const doc = docs[(t + block) % docs.length];
    const gated = (Math.floor(t / docs.length) + block + docs.indexOf(doc)) % 2;
    await trial(doc, i, gated ? signedOrigin : publicOrigin);
  }
}
session({ observe, execute: main, current: () => stage });
