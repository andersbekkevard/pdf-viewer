#!/usr/bin/env node
// Complete keyboard reading tasks, driven from outside the product.
// No waits between a command and its arguments or between repeated taps.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const { session, pause } = require('./session.cjs');

let stage = 'starting';
// One monotonic clock across every navigation. Chrome's per-document
// timeOrigin is tied to the wall clock, which can step during a block.
// Both arms include the return trip from the post-frame acknowledgement.
const now = () => performance.now();
const round = n => Math.round(n * 100) / 100;
const query = page => 'transect' + String(page).padStart(4, '0') + 'north';

// Installed in the normal page world. No extension internals are consulted.
// Resolve after a rendering opportunity with the required pixels and text.
function observe() {
  if (window !== top || !/^(file|https?):/.test(location.protocol)) return;
  const state = window[Symbol.for('pdfv-trial')] = {
    epoch: performance.timeOrigin, keys: [], commits: [], events: {},
  };
  const root = () => document.getElementById('page-container');
  const pf = n => document.getElementById('pf' + n.toString(16));
  const channel = new MessageChannel();
  const after = [];
  channel.port1.onmessage = () => {
    const t = performance.now();
    for (const complete of after.splice(0)) complete(t);
  };
  addEventListener('keydown', e => {
    if (e.isTrusted) state.keys.push([e.key, e.timeStamp]);
  }, true);
  function ready(node, r) {
    if (!node || node.dataset.pdf2htmlRasterState !== 'ready') return false;
    const image = node.querySelector('img.bi[data-reader-raster]');
    if (!image?.complete || image.naturalWidth < Math.round(r.width * devicePixelRatio) - 1) return false;
    const box = image.getBoundingClientRect();
    return ['width','height','left','top'].every(k => Math.abs(box[k] - r[k]) < 2);
  }
  function view(n, all) {
    const node = pf(n), container = root();
    if (!node || !container || !node.querySelector('.t') || !document.getElementById('pdf2html-pageno-current')) return;
    const r = node.getBoundingClientRect(), box = container.getBoundingClientRect();
    if (r.bottom <= box.top || r.top >= box.bottom || !ready(node, r)) return;
    if (all) {
      for (const dir of [-1,1]) {
        for (let i = n + dir; pf(i); i += dir) {
          const neighbor = pf(i), b = neighbor.getBoundingClientRect();
          if (b.bottom <= box.top + 20 || b.top >= box.bottom - 20) break;
          if (!ready(neighbor, b)) return;
        }
      }
    }
    return { n, x:r.left, y:r.top, width:r.width, height:r.height, top:container.scrollTop,
      zoom:Number(container.style.getPropertyValue('--pdf2html-zoom')) };
  }
  function check(spec) {
    const pos = view(spec.n, spec.all !== false);
    if (!pos || !pos.zoom || document.getElementById('pdf2html-finder') ||
        document.getElementById('pdf2html-palette')) return;
    if (spec.zoom && Math.abs(pos.zoom - spec.zoom) > .0002) return;
    if (spec.top != null && Math.abs(pos.top - spec.top) > .8) return;
    if (spec.y != null && Math.abs(pos.y - spec.y) > 1.1) return;
    if (spec.x != null && Math.abs(pos.x - spec.x) > 1.1) return;
    if (spec.search) {
      const input = document.getElementById('pdf2html-search-input');
      const count = document.getElementById('pdf2html-search-count')?.textContent;
      if (input?.value !== spec.search || !/\d+\s*$/.test(count || '')) return;
      const line = pf(spec.n).querySelectorAll('.t')[1];
      if (!line?.textContent.includes(spec.search)) return;
      const r = line.getBoundingClientRect();
      if (r.top < 0 || r.bottom > innerHeight) return;
      pos.line = {x:Math.max(1, r.left + Math.min(18, r.width / 3)), y:(r.top + r.bottom)/2};
      pos.allText = document.documentElement.dataset.readerText === 'complete';
    }
    if (spec.closed && document.getElementById('pdf2html-search')) return;
    if (spec.pin && !document.querySelector('.pdf2html-pin-marker')) return;
    return pos;
  }
  // A single observer also captures the initial position before the driver can
  // run a command. An unexpected return to page top is a measured correction.
  let pending, initial;
  const started = performance.now();
  function commit(spec, pos, end) {
    const entry = { ...pos, browserMs:end, count:state.keys.length };
    if (spec) {
      state.commits.push([spec.label, spec.n, end]);
      pending.resolve(entry);
      pending = null;
    } else {
      state.initial = entry;
      initial?.(entry);
    }
  }
  function tick() {
    const html = document.documentElement, el = root();
    if (el) {
      if (state.events.text == null && html.dataset.readerText === 'complete' &&
          !el.querySelector('.pf[data-reader-pending]') && el.lastElementChild?.querySelector('.t')) {
        after.push(t => { state.events.text ??= t; });
      }
      if (!state.initial) {
        const visible = document.elementsFromPoint(innerWidth/2, 100).find(e => e.classList.contains('pf'));
        const n = visible && parseInt(visible.id.slice(2),16);
        const pos = n && view(n, false);
        if (pos && pos.zoom) after.push(t => { if (!state.initial) commit(null,pos,t); });
      } else if (pending && state.keys.length >= pending.spec.keys) {
        const wait = pending, pos = check(wait.spec);
        if (pos) after.push(t => { if (pending === wait) commit(wait.spec,pos,t); });
      }
    }
    if (after.length) channel.port2.postMessage(null);
    requestAnimationFrame(tick);
  }
  function deadline(promise, name) {
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(Error('Timeout in '+name+' after '+Math.round(performance.now()-started))), 10000);
      promise.then(v => { clearTimeout(timer); ok(v); });
    });
  }
  state.opening = () => state.initial || deadline(new Promise(ok => {initial = ok;}),'open');
  state.arm = spec => {
    if (pending) throw Error('Two pending observations');
    spec.keys = state.keys.length + (spec.inputs || 1);
    state.done = new Promise(resolve => { pending = {spec,resolve}; });
  };
  state.finish = () => deadline(state.done,'frame '+(pending?.spec.label || ''));
  requestAnimationFrame(tick);
}

function controls(page) {
  const key = k => page.keyboard.press(k);
  const keys = async (...list) => { for (const k of list) await key(k); };
  async function go(url) {
    await page.goto(url, {waitUntil:'commit'}).catch(error => {
      if (!/ERR_ABORTED|interrupted/.test(error.message)) throw error;
    });
  }
  async function opened(url) {
    // At commit Chrome can still be replacing the previous document.
    if (page.url().split('#')[0] !== url) {
      await page.waitForURL(u => u.href.split('#')[0] === url, { waitUntil:'commit' });
    }
    const pos = await page.evaluate(() => window[Symbol.for('pdfv-trial')].opening());
    const end = now();
    assert.equal(page.url().split('#')[0], url);
    return { ...pos, end };
  }
  async function frame(spec, send) {
    await page.evaluate(s => window[Symbol.for('pdfv-trial')].arm(s), { label:stage, ...spec });
    const start = now();
    await send();
    const pos = await page.evaluate(() => window[Symbol.for('pdfv-trial')].finish());
    return { ...pos, start, end:now() };
  }
  async function find(n) {
    const word = query(n);
    return frame({n, search:word}, async () => {
      await key('Meta+k');
      await page.keyboard.insertText(word);
      await key('Enter');
    });
  }
  async function jump(n) {
    return frame({n, y:8}, async () => {
      await key(':');
      await page.keyboard.type(String(n));
      await key('Enter');
    });
  }
  async function escape() {
    await key('Escape');
    await page.waitForFunction(() => !document.getElementById('pdf2html-search'));
  }
  async function fullText(doc) {
    await page.waitForFunction(() => window[Symbol.for('pdfv-trial')].events.text);
    const result = await page.evaluate(() => {
      const s = window[Symbol.for('pdfv-trial')], pages = [...document.querySelectorAll('#page-container .pf')];
      return {pages: pages.length, lines: pages.every(pf => !!pf.querySelector('.t')),
        text:s.events.text, keys:s.keys.length, frames:s.commits.length};
    });
    assert.equal(result.pages, doc.pages);
    assert(result.lines);
    return result;
  }
  return { key, keys, go, opened, frame, find, jump, escape, fullText };
}

async function run(env) {
  const { page, context, scratch, docs, block, count, signedOrigin, publicOrigin, log } = env;
  const { key, keys, go, opened, frame, find, jump, escape, fullText } = controls(page);
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));

  async function quote(pos, url) {
    await escape();
    const start = now();
    await page.mouse.click(pos.line.x, pos.line.y, { clickCount:3 });
    await key(':');
    await page.keyboard.type('y q');
    await key('Enter');
    const result = await page.evaluate(async ({url, word, n}) => {
      // A previous trial's clipboard cannot end a sample. Both the generated
      // text and the link including the exact query and page must match.
      const start = performance.now();
      const end = url + '#page=' + n;
      const expected = document.getElementById('pf'+n.toString(16)).querySelectorAll('.t')[1];
      let text;
      do {
        text = await navigator.clipboard.readText();
        if (text.endsWith(end)) break;
        await new Promise(ok => setTimeout(ok, 5));
      } while (performance.now() - start < 2000);
      const line = text.split('\n')[0].replace(/\s+/g,' ').trim();
      const ok = line === '> ' + expected.textContent.replace(/\s+/g,' ').trim() &&
        line.includes(word) && text.endsWith(end) && text.includes('p. ' + n + '\n');
      return { ok, length:text.length,
        correctAddress:text.endsWith(end), correctWord:line.includes(word) };
    }, { url, word:query(pos.n), n:pos.n });
    const end = now();
    assert(result.ok, 'incorrect quote '+JSON.stringify(result));
    return { ...result, start, end };
  }

  async function restore(url, saved, switchDocument) {
    if (!switchDocument) await go('about:blank');
    const start = now();
    if (switchDocument) await keys('Meta+p','Enter');
    else await go(url);
    const first = await opened(url);
    assert.equal(first.n, saved.n, 'unexpected page on return');
    assert(Math.abs(first.zoom-saved.zoom) < .0002);
    const hits = Math.abs(first.y-saved.y) <= 1.1 && Math.abs(first.x-saved.x) <= 1.1;
    // The starting build saves the right page but loses the offset. Give
    // either build the same shortest known recovery with zero reaction time.
    const pos = hits ? first : await frame({n:saved.n, y:saved.y, x:saved.x, inputs:2, all:false},
      () => keys('j','j'));
    assert(Math.abs(pos.y-saved.y)<=1.1 && Math.abs(pos.x-saved.x)<=1.1);
    return { start, end:pos.end, first:first.end, corrected:!hits, n:pos.n,
      error:Math.abs(first.y-saved.y), finalError:Math.abs(pos.y-saved.y) };
  }

  async function journey(doc, i, server) {
    const ms = {}, trace = {}, at = Date.now(), load = os.loadavg();
    let lastEnd = 0;
    function record(name, start, end, detail = {}) {
      const duration = round(end - start);
      assert(start >= lastEnd, 'overlapping task clocks at ' + name);
      lastEnd = end;
      assert(duration > 0 && !ms[name], name + ' invalid duration ' + duration);
      ms[name] = duration;
      trace[name] = { start, end, ...detail };
    }
    const file = path.join(scratch, 'local-' + i + '-' + doc.name + '.pdf');
    fs.writeFileSync(file, Buffer.concat([doc.pdf, Buffer.from('\n% copy ' + i + '\n')]));
    fs.utimesSync(file, 1000, 1000);
    const local = pathToFileURL(file).href;
    await go('about:blank');
    stage = 'openFind';
    const early = Math.round(doc.pages*(.25 + .04 * (i%4)));
    const far = Math.floor(doc.pages*.86);
    const start = now();
    await go(local);
    const initial = await opened(local);
    assert.equal(initial.n,1);
    const hit = await find(early);
    record(stage, start, hit.end, { n:early, opening:initial.end-start, full:hit.allText });
    stage = 'quote';
    const clip = await quote(hit, local);
    record(stage, clip.start, clip.end, { n:early, valid:clip.ok, length:clip.length });
    trace.local = await fullText(doc);
    await key('Escape');
    await frame({ n:1, top:initial.top }, () => key('Meta+z'));

    stage = 'enter the page';
    // Leave room for both directions. At the very top the original fork
    // loses a reverse tap during animation. Exercise that case separately.
    const inside = await frame({ n:1, top:initial.top+60 }, () => key('j'));
    stage = 'scan';
    const scan = await frame({n:1, top:inside.top+120, inputs:4}, () => keys('j','j','j','k'));
    record(stage, scan.start, scan.end, { delta:scan.top-inside.top });
    stage = 'skim';
    const step = await page.evaluate(() => document.getElementById('page-container').clientHeight/2);
    const next = await page.evaluate(top => {
      const root = document.getElementById('page-container');
      const pf = [...root.querySelectorAll('.pf')].find(p => {
        const r = p.getBoundingClientRect();
        return r.top + root.scrollTop <= top && r.bottom + root.scrollTop > top;
      });
      return parseInt(pf.id.slice(2),16);
    }, scan.top + 3*step + 100);
    const skim = await frame({ n:next, top:scan.top+3*step, inputs:3 }, () => keys('d','d','d'));
    record(stage, skim.start, skim.end, { delta:skim.top-scan.top, step });

    stage = 'page';
    const mid = Math.round(doc.pages*(.46 + .02*(i%5)));
    const landing = await jump(mid);
    record(stage, landing.start, landing.end, { n:mid, y:landing.y });
    stage = 'turn';
    const turned = await frame({n:mid+1, y:8}, () => key('e'));
    const returned = await frame({n:mid, y:8}, () => key('q'));
    record(stage, turned.start, returned.end, { n:mid, forward:turned.end-turned.start });
    stage = 'zoom';
    const magnify = Math.round(1000*(initial.zoom/.9))/1000;
    const enlarged = await frame({ n:mid, zoom:magnify }, () => key('Meta+='));
    const fit = await frame({ n:mid, zoom:initial.zoom }, () => key('Meta+0'));
    record(stage, enlarged.start, fit.end, { n:mid, fit:fit.zoom, enlarged:enlarged.zoom });
    // Set the reading point with real taps. This is a known offset, so the
    // same two taps can recover it on a reader that only remembers a page.
    stage = 'set pin';
    await jump(mid);
    const saved = await frame({n:mid, y:8-120, inputs:2}, () => keys('j','j'));
    await frame({n:mid, y:saved.y, pin:true}, () => key('Control+Shift+P'));
    stage = 'retrace';
    const match = await find(far);
    await escape();
    const back = await frame({n:mid, y:saved.y, x:saved.x, closed:true}, () => key('Meta+z'));
    record(stage, match.start, back.end, { n:mid, dest:far, find:match.end-match.start });
    stage = 'leave pin';
    await jump(early);
    stage = 'pin';
    const restored = await frame({ n:mid, y:saved.y, x:saved.x }, () => key('Control+Shift+O'));
    record(stage, restored.start, restored.end, { n:mid, y:restored.y });

    // Give either version its normal 120 ms position-save window. This is
    // outside the task clock. Closing during a scroll is tested separately.
    await pause(180);
    stage = 'resume';
    const resume = await restore(local, saved, false);
    record(stage,resume.start,resume.end,resume);
    trace.reopened = await fullText(doc);
    await pause(180);
    stage = 'webQuote';
    const offset = server.events.length;
    const web = server.url + '/' + i + '/' + doc.name + '.pdf?source=' + i;
    await go('about:blank');
    const webStart = now();
    await go(web);
    const cover = await opened(web);
    assert.equal(cover.n,1);
    const webHit = await find(far);
    const webClip = await quote(webHit, web);
    const requests = server.events.slice(offset);
    assert.equal(requests.length,1);
    assert.equal(requests[0].mode,'navigate');
    assert.equal(requests[0].signed, server.gated);
    record(stage,webStart,webClip.end,{ n:far, opening:cover.end-webStart,
      found:webHit.end-webStart, full:webHit.allText, valid:webClip.ok, requests });
    trace.web = await fullText(doc);
    stage = 'switch';
    const switched = await restore(local, saved, true);
    record(stage, switched.start, switched.end, switched);
    trace.switched = await fullText(doc);
    assert.deepEqual(errors, []);
    assert.equal(Object.keys(ms).length, 12);
    log({ trial:i, doc:doc.name, block, gated:server.gated, at, load, clock:'driver-monotonic', ms, trace });
    console.log(i,doc.name,JSON.stringify(ms));
  }

  stage = 'warmup';
  const setup = signedOrigin.url + '/900000/report.pdf';
  await go(setup);
  await opened(setup);
  await fullText(docs[0]);
  await pause(300);
  for (let t=0;t<count;t++) {
    // Isolate independent journeys without inserting think time into a
    // task. The old library rounds to whole seconds and can otherwise
    // choose a previous trial's document. Test that tie separately.
    await go('about:blank');
    await pause(1001 - Date.now()%1000);
    const doc = docs[(t + block) % docs.length];
    const gated = (Math.floor(t/docs.length) + block + docs.indexOf(doc)) % 2;
    // Cookies match across ports on ::1. Keep the public case anonymous.
    if (gated) await context.addCookies([{ name:'session', value:'ok', url:signedOrigin.url }]);
    else await context.clearCookies({ name:'session' });
    await journey(doc,block*1000+t,gated ? signedOrigin : publicOrigin);
  }
}

session({observe, execute:run, current:() => stage});
