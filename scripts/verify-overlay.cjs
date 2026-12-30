#!/usr/bin/env node
/*
 * Overlay behavior proof against a real cached document.
 *
 * Usage: verify-overlay.cjs <viewer-url-or-path> [--base URL] [--only <group,...>]
 *   e.g. http://127.0.0.1:7441/r/<hash>/
 *
 * Groups (all by default; an unknown name is an error):
 *   geometry    zoom lives on pages; Vimium-sized steps; link destinations;
 *               zoom changes keep the reading position; sidebar shift
 *   navigation  page jumps land the page top 8 px below the viewport top;
 *               outline jumps land their destination at the viewport top;
 *               marks, resume, e/q, c
 *   sidebar     outline + thumbnail keyboard commits, one active outline row
 *   focus       who gets the keys: the page, the sidebar or an open modal
 *   commands    palette commands, preferences, settings, cheatsheet, yank
 *   search      `/` search, Enter lands inside the scrolloff band, n cycles
 *   quickopen   ⌘O / ⌘P / ⌘K: preview and Esc restore, one history entry per
 *               commit, previous document, no-outline pages, prefixes, find
 *   interaction arrows, paging/history/zoom keys, dark, counter, quote, state
 *   smoke       boot, raster readiness (reader), find, assets, console
 *   quality     lossless, device-resolution images through zoom, pan and display changes
 *   paint       (reader) after jumps, history and pins, on-screen pages paint their raster
 *
 * The document should have an outline and internal links. This is a
 * supplement to the real Vimium check (scripts/verify-vimium.sh), not a replacement: synthetic
 * keys reach the page, but Vimium itself is not loaded.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { patient, waitFor, browserPath, scrollUntilStill } = require('./lib/scratch.cjs');

const GROUPS = ['interaction', 'smoke', 'geometry', 'navigation', 'sidebar', 'focus', 'commands', 'selection',
  'quickopen', 'search', 'pins', 'paint', 'quality', 'hierarchy'];

let BASE = process.env.PDFV_BASE || 'http://localhost:7435';
const VIEWPORT = { width: 1440, height: 1000 };
const TOL = 1.5;
const PAGE_LEAD = 8;

const args = process.argv.slice(2);
const target = args[0] && !args[0].startsWith('--') ? args[0] : null;
const baseIdx = args.indexOf('--base');
if (baseIdx >= 0 && args[baseIdx + 1]) BASE = args[baseIdx + 1].replace(/\/$/, '');
const stray = args.filter((arg, i) => arg.startsWith('--') ? !['--base', '--only'].includes(arg) : i > 0 && !['--base', '--only'].includes(args[i - 1]));
if (args.filter((arg) => arg === '--only').length > 1) stray.push('(--only twice)');
if (stray.length) {
  console.error(`verify-overlay: unknown argument ${stray.join(' ')}`);
  process.exit(2);
}
const onlyIdx = args.indexOf('--only');
const only = onlyIdx >= 0 ? new Set((args[onlyIdx + 1] || '').split(',')) : null;
const unknown = only ? [...only].filter((name) => !GROUPS.includes(name)) : [];
if (unknown.length) {
  console.error(`verify-overlay: no group ${unknown.map((g) => `"${g}"`).join(', ')}; groups: ${GROUPS.join(', ')}`);
  process.exit(2);
}
if (!target) {
  console.error('usage: verify-overlay.cjs <viewer-url-or-path> [--only geometry,navigation,...]');
  process.exit(2);
}
const URL = /^https?:/.test(target) ? target : BASE + (target.startsWith('/') ? '' : '/') + target;

BASE = new globalThis.URL(URL).origin;
let activeBrowser;
const results = [];
let group = null;                 // the group whose checks are running
const judged = new Set();         // groups that recorded at least one check
function record(name, ok, detail) {
  if (group) judged.add(group);
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
const near = (a, b, tol = TOL) => typeof a === 'number' && Math.abs(a - b) <= tol;

// In-page helpers, installed after every load.
function installProbe() {
  const pc = document.getElementById('page-container');
  const pages = Array.from(pc.querySelectorAll('.pf'));
  const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  // Wait for any scroll the last action started to finish: it can begin a few
  // frames late, and is over once nothing has moved for a while.
  let moved = 0;
  pc.addEventListener('scroll', () => { moved = performance.now(); }, { passive: true });
  const settle = async () => {
    const start = performance.now();
    while (moved < start && performance.now() - start < 250) await frames();
    while (performance.now() - moved < 100 && performance.now() - start < 5000) await frames();
    await frames();
  };
  window.__probe = {
    pc,
    pages,
    frames,
    settle,
    page(n) { return document.getElementById('pf' + n.toString(16)); },
    pageTop(pf) { return pf.getBoundingClientRect().top - pc.getBoundingClientRect().top; },
    anchor() {
      const top = pc.getBoundingClientRect().top;
      for (const pf of pages) {
        const r = pf.getBoundingClientRect();
        if (r.bottom > top) return { id: pf.id, frac: (top - r.top) / r.height };
      }
      return null;
    },
    mostVisible() {
      const box = pc.getBoundingClientRect();
      let best = -1, bestO = -1;
      pages.forEach((pf, i) => {
        const r = pf.getBoundingClientRect();
        const o = Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top);
        if (o > bestO) { bestO = o; best = i; }
      });
      return best + 1;
    },
    scrollToPage(n, frac) {
      const pf = this.page(n);
      return window.scrollUntilStill(pc, () => this.pageTop(pf) + (frac || 0) * pf.getBoundingClientRect().height);
    },
    // Screen y (relative to the viewport top) of a link's destination, or
    // null when it has none.
    destY(a) {
      const reader = a.getAttribute('data-reader-dest');
      if (reader) {
        const d = JSON.parse(reader), pf = this.page(d[0]);
        const r = pf.getBoundingClientRect();
        return {page: pf.id, y: r.top + d[3] * r.height / parseFloat(pf.style.height) - pc.getBoundingClientRect().top,
          atEnd: pc.scrollTop >= pc.scrollHeight - pc.clientHeight - 1};
      }
      return null;
    },
    outlineLinks() { return Array.from(document.querySelectorAll('#outline a.l[data-dest-detail], #outline a.l[data-reader-dest]')); },
    activeOutline() { return Array.from(document.querySelectorAll('#outline a.pdf2html-active')); },
    zoomVar() { return parseFloat(getComputedStyle(pc).getPropertyValue('--pdf2html-zoom')); },
    clips: [],
  };
  // Record clipboard writes: headless Chromium does not hand them back.
  const write = navigator.clipboard.writeText.bind(navigator.clipboard);
  navigator.clipboard.writeText = (t) => { window.__probe.clips.push(t); return write(t).catch(() => {}); };
}

async function main() {
  const browser = activeBrowser = await chromium.launch({ headless: true, executablePath: browserPath() });
  const context = await browser.newContext({ viewport: VIEWPORT });
  context.setDefaultTimeout(patient(30000));
  await context.addInitScript('window.' + scrollUntilStill.name + ' = ' + scrollUntilStill);
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new globalThis.URL(URL).origin });
  const page = await context.newPage();
  const errors = [];
  const failedAssets = [];
  page.on('requestfailed', r => {if(r.url().includes('/_assets/')) failedAssets.push(r.url());});
  page.on('response', r => {if(r.url().includes('/_assets/') && r.status()>=400) failedAssets.push(r.url());});
  let reader = false;
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

  const probe = (fn, arg) => page.evaluate(fn, arg);
  const settle = () => probe(() => window.__probe.settle());

  async function load({ reset = false, prefs = {} } = {}) {
    total = 0;
    if (reset) {
      // Leave the old viewer and drain its pagehide keepalive writes before
      // deleting state, or it can repopulate the daemon after the reset.
      await page.goto(BASE + '/', { waitUntil: 'networkidle' });
      // Position, marks and zoom also live in the daemon (daemon/state.py);
      // a daemon without those routes answers 404/405, which is fine.
      const entry = /^\/(?:r\/)?([a-f0-9]{6,32})\//.exec(new globalThis.URL(URL).pathname);
      if (entry) await context.request.delete(`${BASE}/entry/${entry[1]}/state`).catch(() => {});
      await page.evaluate((p) => {
        localStorage.clear();
        for (const [k, v] of Object.entries(p)) localStorage.setItem(k, v);
      }, prefs);
    }
    const resp = await page.goto(URL, { waitUntil: 'load', timeout: patient(60000) });
    if (!resp || !resp.ok()) throw new Error(`viewer did not load: ${URL}`);
    await page.waitForSelector('#pdf2html-pageno-current', { state: 'attached', timeout: patient(30000) });
    await page.waitForFunction(() => document.querySelector('[data-reader-raster]')
      && document.getElementById('page-container').style.getPropertyValue('--pdf2html-zoom'),
      null, { timeout: patient(30000), polling: 100 });
    reader = await page.evaluate(() => !!document.querySelector('[data-reader-raster]'));
    if (reader) await page.waitForFunction(() => document.documentElement.dataset.readerText === 'complete', null, {timeout: patient(60000)});
    await page.evaluate(installProbe);
    total = await probe(() => window.__probe.pages.length);
    await settle();
    await page.waitForTimeout(300);
  }
  async function blurToDocument() {
    await probe(() => {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      getSelection().removeAllRanges();
    });
  }
  async function palette(text) {
    await blurToDocument();
    await page.keyboard.press(':');
    await page.waitForSelector('#pdf2html-palette-input', { timeout: patient(3000) });
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(150);
    await settle();
  }
  const run = (name) => {
    if (!GROUPS.includes(name)) throw new Error(`group ${name} is missing from GROUPS`);
    if (only && !only.has(name)) return false;
    group = name;
    return true;
  };
  // What the viewer does after a render or a save takes as long as the machine
  // needs: wait for the state itself, then judge the last value read. Fixed
  // waits are for checks that nothing happens.
  async function until(read, ok, timeoutMs = 15000) {
    let value;
    await waitFor(async () => ok(value = await read()), timeoutMs, 50);
    return value;
  }
  const zoomIs = (z, tol = 0.001) => until(() => probe(() => window.__probe.zoomVar()), (v) => near(v, z, tol));
  // Test pages scale with the document so short papers and long books both
  // work: pick(n) is n clamped to the document, minus a margin at the end.
  let total = 0;
  const pick = (n, margin = 3) => Math.max(2, Math.min(n, total - margin));

  if (run('interaction') && process.env.PDFV_SYNTHETIC === '1') {
    let release;
    const gate = new Promise(r => {release=r;});
    let ranges = 0;
    await page.route('**/r/*/text/**', async route => {ranges++; await gate; await route.continue();});
    const earlyQuery = n => 'Line 37 of page ' + n + ':';
    async function searchPendingPage(n) {
      await page.keyboard.press('Meta+k');
      await page.locator('#pdf2html-finder-input').fill(earlyQuery(n));
      await page.locator('.pdf2html-finder-row.active[data-kind="find"]').waitFor();
      await page.keyboard.press('Enter');
    }
    try {
      await page.goto(URL, {waitUntil:'load'});
      await page.waitForSelector('.pf[data-pdf2html-raster-state="ready"]', {timeout: patient(30000)});
      await probe(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      record('[reader] first raster paints before all text', await probe(() => document.documentElement.dataset.readerText==='loading' && document.querySelectorAll('[data-reader-pending]').length>0));
      await searchPendingPage(98);
      record('a find on a pending page remains open', await probe(() =>
        !!document.getElementById('pdf2html-search-input') && !document.getElementById('pdf2html-toast')?.textContent));
      await page.keyboard.press('Escape');
      await searchPendingPage(159);
    } finally {release();}
    await page.waitForFunction(() => document.documentElement.dataset.readerText==='complete', null, {timeout: patient(60000)});
    record('[reader] progressive ranges complete the text layer', ranges>0 && await probe(() => !document.querySelector('[data-reader-pending]') && document.querySelector('#pf9f .t')!==null));
    await page.unroute('**/r/*/text/**');
    await page.evaluate(installProbe);
    await settle();
    record('only the current find jumps when pending text arrives', await probe(query => {
      const range = [...(CSS.highlights.get('pdf2html-search-hit') || [])][0];
      return range?.toString() === query && range.startContainer.parentElement.closest('.pf').id === 'pf9f'
        && range.getBoundingClientRect().top >= 0 && range.getBoundingClientRect().bottom <= innerHeight;
    }, earlyQuery(159)));
    await page.keyboard.press('Escape');
    await blurToDocument();
    await page.keyboard.press('Meta+z');
    await settle();
    record('one undo returns past the cancelled pending find', await probe(() => window.__probe.mostVisible() === 1));
  }

  if (run('smoke')) {
    await load({reset: true});
    record('overlay boots with pages and sidebar', (process.env.PDFV_FIXTURE_PAGES ? total === +process.env.PDFV_FIXTURE_PAGES : total > 0) && await page.locator('#sidebar').count() === 1);
    if (reader) {
      await page.waitForSelector('.pf[data-pdf2html-raster-state="ready"]', {timeout: patient(30000)});
      record('[reader] first raster is ready', true);
    }
    record('native find works', await probe(() => window.find('heading')));

  }

  if (run('interaction')) {
    await load({reset: true});
    {
      const top = () => probe(() => window.__probe.pc.scrollTop);
      const pageTop = n => probe(n => window.__probe.pageTop(window.__probe.page(n)), n);
      await palette('5');
      await blurToDocument();
      await page.keyboard.press('ArrowRight'); await settle();
      record('ArrowRight advances a page', near(await pageTop(6), PAGE_LEAD));
      await page.keyboard.press('ArrowLeft'); await settle();
      record('ArrowLeft goes back a page', near(await pageTop(5), PAGE_LEAD));
      for (const [key, amount] of [['ArrowDown',60], ['ArrowUp',-60], ['Space',900], ['Shift+Space',-900], ['PageDown',900], ['PageUp',-900]]) {
        const before = await top();
        await page.keyboard.press(key); await settle();
        record(key + ' scrolls the document', near((await top()) - before, amount));
      }
      await page.keyboard.press('End'); await settle();
      record('End reaches document end', await probe(() => {const p=window.__probe.pc; return p.scrollTop >= p.scrollHeight-p.clientHeight-1;}));
      await page.keyboard.press('Home'); await settle();
      record('Home reaches document start', near(await top(),0));
      await palette('5'); await palette('12'); await blurToDocument();
      await page.keyboard.press('Meta+z'); await settle();
      record('Cmd-Z restores the previous jump', near(await pageTop(5),PAGE_LEAD));
      await page.keyboard.press('Meta+Shift+z'); await settle();
      record('Cmd-Shift-Z redoes the jump', near(await pageTop(12),PAGE_LEAD));
      await page.keyboard.press('Meta+b'); await page.waitForTimeout(900);
      const sizes = () => probe(() => ({sidebar:document.getElementById('sidebar').getBoundingClientRect().width, page:window.__probe.pages[0].getBoundingClientRect().width}));
      for (const mod of ['Meta','Control']) {
        await palette('zoom 1'); await zoomIs(1);
        const a=await sizes();
        await blurToDocument(); await page.keyboard.press(mod+'+Equal'); await settle();
        const b=await until(sizes, v => v.page>a.page);
        record(mod+' plus zooms pages without changing sidebar width', b.page>a.page && near(a.sidebar,b.sidebar));
        await page.keyboard.press(mod+'+Minus'); await settle();
        const c=await until(sizes, v => v.page<b.page);
        record(mod+' minus shrinks pages without changing sidebar width', c.page<b.page && near(a.sidebar,c.sidebar));
        await page.keyboard.press(mod+'+Digit0'); await settle();
        record(mod+' 0 restores auto zoom', await until(() => probe(() => Object.keys(localStorage).some(k=>k.startsWith('pdf2html-zoom:') && localStorage[k]==='auto')), Boolean));
      }
      await page.keyboard.press('Escape');
      await palette('dark');
      record(':dark enables dark pages', await probe(() => document.body.classList.contains('pdf2html-dark-pages')));
      if (reader) record('[reader] text remains transparent in dark mode', await probe(() => getComputedStyle(document.querySelector('.t')).color === 'rgba(0, 0, 0, 0)'));
      await palette('dark');
      record(':dark disables dark pages', !await probe(() => document.body.classList.contains('pdf2html-dark-pages')));
      await blurToDocument(); await page.keyboard.press('Alt+KeyN'); await settle();
      record('Option+N enables dark pages and remembers it', await probe(() => document.body.classList.contains('pdf2html-dark-pages') && localStorage.getItem('pdf2html-dark-pages')==='1'));
      record('Option+N says what it did', await probe(() => (document.getElementById('pdf2html-toast')||{}).textContent === 'Dark pages on'));
      await probe(() => document.dispatchEvent(new CustomEvent('pdf2html-toggle-dark')));
      record('Anders Dark Mode toggle event disables dark pages', !await probe(() => document.body.classList.contains('pdf2html-dark-pages')));
      await palette('counter brief');
      record(':counter brief can disable default page feedback', await probe(() => localStorage.getItem('pdf2html-pageno-brief')==='0'));
      await palette('counter');
      await palette('counter brief');
      record(':counter brief hides the persistent counter', await probe(() => localStorage.getItem('pdf2html-pageno-brief')==='1' && document.body.classList.contains('pageno-hidden')));
      await palette('5');
      record('brief counter flashes on page change', await probe(() => document.body.classList.contains('pageno-flash')));
      record('brief counter flash expires', !await until(() => probe(() => document.body.classList.contains('pageno-flash')), (on) => !on, 6000));
      await probe(() => {const r=document.createRange(); r.selectNodeContents(window.__probe.page(5).querySelector('.t')); getSelection().removeAllRanges(); getSelection().addRange(r);});
      // Palette opening must preserve the selected quote.
      await page.keyboard.press(':'); await page.keyboard.type('yank quote'); await page.keyboard.press('Enter');
      const quote=await until(() => probe(() => window.__probe.clips.at(-1)||''), q => q.includes('Page 5 heading'));
      record(':yank quote copies selection and page reference', quote.includes('Page 5 heading') && quote.includes('5'));
      // The toast waits for the browser's own answer, after the copy is recorded.
      record('copy toast is visible and accessible', await until(() => probe(() => {const t=document.getElementById('pdf2html-toast'); return !!t && t.classList.contains('shown') && t.getAttribute('role')==='status' && /copied/i.test(t.textContent);}), Boolean));
      record('toast expires', !await until(() => probe(() => document.getElementById('pdf2html-toast').classList.contains('shown')), (on) => !on, 6000));
      await palette('5'); await palette('mark b'); await palette('zoom 1.5'); await palette('12');
      const hash = /^\/(?:r\/)?([a-f0-9]+)\//.exec(new globalThis.URL(URL).pathname)[1];
      const stored = (v) => v.position?.value.page===12 && v.zoom?.value==='1.5' && v.marks?.value.b?.page===5;
      const state = await until(async () => (await context.request.get(BASE+'/entry/'+hash+'/state')).json(), stored);
      record('daemon stores position, zoom and marks', stored(state), JSON.stringify(state));
      await page.goto(BASE+'/', {waitUntil:'networkidle'});
      await page.evaluate(() => localStorage.clear());
      await load();
      record('daemon restores zoom without localStorage', near(await zoomIs(1.5),1.5,.001));
      record('daemon restores position without localStorage', near(await until(() => pageTop(12), v => near(v,PAGE_LEAD)),PAGE_LEAD));
      await palette('jump b');
      record('daemon restores marks without localStorage', near(await pageTop(5),PAGE_LEAD));
      // Near the end, where the automatic size cannot reach the place.
      await page.goto(BASE+'/', {waitUntil:'networkidle'});
      await page.evaluate(() => localStorage.clear());
      const place = {page: total, anchor: {page: total, y: .35, x: 0}};
      for (const [key, value] of [['position', place], ['zoom', '2.2']]) {
        await context.request.put(`${BASE}/entry/${hash}/state/${key}`, {data: {value, ts: Date.now()}});
      }
      await load();
      await page.waitForTimeout(1200);
      const reached = await probe(n => -window.__probe.pageTop(window.__probe.page(n)) / window.__probe.page(n).getBoundingClientRect().height, total);
      record('daemon restores a place near the end at its own zoom', near(reached, .35, .01) && near(await probe(() => window.__probe.zoomVar()),2.2,.001), `at ${reached.toFixed(3)} of the last page`);
      const kept = await (await context.request.get(BASE+'/entry/'+hash+'/state')).json();
      record('opening there keeps the saved place', near(kept.position?.value.anchor?.y, .35, .01), JSON.stringify(kept.position?.value));
    }
  }

  // ===================================================================== geometry
  if (run('geometry')) {
    await load({ reset: true });
    const placement = await probe(() => {
      const p = window.__probe;
      return {
        scrollerZoom: getComputedStyle(p.pc).zoom,
        pageZoom: getComputedStyle(p.pages[0]).zoom,
        clientHeight: p.pc.clientHeight,
        boxHeight: p.pc.getBoundingClientRect().height,
      };
    });
    record('scroller carries no zoom', placement.scrollerZoom === '1',
      `#page-container zoom=${placement.scrollerZoom}, .pf zoom=${placement.pageZoom}`);
    record('scroller clientHeight is screen px', near(placement.clientHeight, placement.boxHeight, 1),
      `clientHeight=${placement.clientHeight}, visible height=${placement.boxHeight}`);

    await probe(() => window.__probe.scrollToPage(2, 0.2));
    const steps = await probe(async () => {
      const p = window.__probe;
      const pf = p.page(3);
      const a = pf.getBoundingClientRect().top;
      p.pc.scrollBy({ top: 60, behavior: 'instant' });
      await p.frames();
      const b = pf.getBoundingClientRect().top;
      p.pc.scrollBy({ top: 0.5 * p.pc.clientHeight, behavior: 'instant' });
      await p.frames();
      const c = pf.getBoundingClientRect().top;
      return { j: a - b, d: b - c, half: p.pc.getBoundingClientRect().height / 2 };
    });
    record('j step (scrollBy 60) moves 60 screen px', near(steps.j, 60), `moved ${steps.j.toFixed(1)} px`);
    record('d step (half clientHeight) moves half the viewport', near(steps.d, steps.half),
      `moved ${steps.d.toFixed(1)} px of ${steps.half.toFixed(1)} px`);

    const links = await probe(async () => {
      const p = window.__probe;
      const out = [];
      for (const a of p.pc.querySelectorAll('a.l[data-dest-detail], a.l[data-reader-dest]')) {
        if (out.length >= 4) break;
        if (!p.destY(a)) continue;
        p.pc.scrollTop = 0;
        await p.frames();
        a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await p.frames();
        out.push(p.destY(a));
      }
      history.replaceState(null, '', location.pathname);
      return out;
    });
    if (!links.length) record('internal links land at viewport top', true, 'skipped: no XYZ links');
    else {
      const bad = links.filter((l) => !l.atEnd && !near(l.y, 0, 2));
      record('internal links land at viewport top', bad.length === 0,
        links.map((l) => `${l.page}:${l.y.toFixed(1)}`).join(' '));
    }

    await probe(() => window.__probe.scrollToPage(4, 0.6));
    await page.waitForTimeout(200);
    const current = await probe(() => ({
      overlap: window.__probe.mostVisible(),
      counter: +document.getElementById('pdf2html-pageno-current').textContent,
    }));
    record('[reader] counter matches viewport overlap', current.counter === current.overlap,
      `counter=${current.counter}, overlap=${current.overlap}`);

    const zoomCase = async (label, act, done = () => null) => {
      await probe(() => window.__probe.scrollToPage(5, 0.37));
      await settle();
      const a = await probe(() => window.__probe.anchor());
      await act();
      await done();
      await page.waitForTimeout(250);
      await settle();
      const b = await probe(() => window.__probe.anchor());
      const ok = a && b && a.id === b.id && Math.abs(a.frac - b.frac) < 0.01;
      record(`${label} keeps reading position`, ok,
        `${a && a.id}@${a && a.frac.toFixed(3)} -> ${b && b.id}@${b && b.frac.toFixed(3)}`);
    };
    await zoomCase(':zoom 1.2', () => palette('zoom 1.2'), () => zoomIs(1.2));
    record(':zoom 1.2 applies the zoom', near(await probe(() => window.__probe.zoomVar()), 1.2, 0.001));
    await zoomCase(':zoom auto', () => palette('zoom auto'),
      () => until(() => probe(() => window.__probe.zoomVar()), (z) => !near(z, 1.2, 0.001)));
    const autoZoom = await probe(() => window.__probe.zoomVar());
    await zoomCase('Cmd+= (page zoom)', async () => { await blurToDocument(); await page.keyboard.press('Meta+Equal'); },
      () => until(() => probe(() => window.__probe.zoomVar()), (z) => z > autoZoom + 0.01));
    const plus = await probe(() => ({ z: window.__probe.zoomVar() }));
    record('Cmd+= raises the one page zoom', plus.z > autoZoom + 0.01,
      `zoom ${autoZoom.toFixed(3)} -> ${plus.z.toFixed(3)}`);
    await zoomCase('Cmd+0 (back to auto-fit)', async () => { await page.keyboard.press('Meta+Digit0'); }, () => zoomIs(autoZoom));
    record('Cmd+0 restores auto-fit', near(await probe(() => window.__probe.zoomVar()), autoZoom, 0.001));
    await zoomCase('window resize (auto)', () => page.setViewportSize({ width: 1100, height: 1000 }));
    // Stands in for a slide deck (1920 pt wide) in half a screen: a window
    // less than half the page's own width.
    const first = await probe(() => parseFloat(document.getElementById('pf1').style.width));
    await page.setViewportSize({ width: Math.round(first * 0.5), height: 1000 });
    // The new size waits for its page image.
    await page.waitForFunction(() => Math.abs(document.getElementById('pf1').getBoundingClientRect().width
      - 0.85 * document.getElementById('page-container').clientWidth) < 2, null, { timeout: patient(20000) }).catch(() => {});
    const narrow = await probe(() => ({
      page: document.getElementById('pf1').getBoundingClientRect().width,
      room: document.getElementById('page-container').clientWidth,
    }));
    record('auto-fit shows the whole width of a page twice as wide as the window', near(narrow.page, 0.85 * narrow.room, 2),
      `page ${narrow.page.toFixed(0)} px in ${narrow.room} px`);
    await page.setViewportSize(VIEWPORT);
    await page.waitForTimeout(250);

    await page.keyboard.press('Meta+b');
    await page.waitForTimeout(900);
    const shift = await probe(() => {
      const sb = document.getElementById('sidebar').getBoundingClientRect();
      const pf = window.__probe.pages[0].getBoundingClientRect();
      return {
        shown: document.body.classList.contains('sidebar-shown'),
        shifted: document.body.classList.contains('pdf2html-page-shifted'),
        gap: pf.left - sb.right,
      };
    });
    if (!shift.shown) record('sidebar shift leaves 14 px gutter', false, 'sidebar did not open');
    else if (!shift.shifted) record('sidebar shift leaves 14 px gutter', shift.gap >= 14 - TOL, `no shift needed, gap ${shift.gap.toFixed(1)} px`);
    else record('sidebar shift leaves 14 px gutter', near(shift.gap, 14), `gap ${shift.gap.toFixed(1)} px`);
    await palette('zoom 3');
    await zoomIs(3);
    await settle();
    const wide = await probe(async () => {
      const { pc, pages, frames } = window.__probe;
      pc.scrollLeft = 0;
      for (let i = 0; i < 6; i++) await frames();
      return { page: pages[0].getBoundingClientRect().width, room: pc.clientWidth,
        gap: pages[0].getBoundingClientRect().left - document.getElementById('sidebar').getBoundingClientRect().right };
    });
    record('a page wider than the window starts beside the sidebar', wide.page > wide.room && near(wide.gap, 14), JSON.stringify(wide));
  }

  // =================================================================== navigation
  if (run('navigation')) {
    await load({ reset: true });
    const pageTop = (n) => probe((k) => window.__probe.pageTop(window.__probe.page(k)), n);

    const p1 = pick(42, 5);
    await palette(String(p1));
    record(`:${p1} lands the page top at the lead`, near(await pageTop(p1), PAGE_LEAD), `top ${(await pageTop(p1)).toFixed(1)} px`);

    await palette('mark a');
    await palette(String(pick(120, 1)));
    await palette('jump a');
    record(':jump returns to the marked page', near(await pageTop(p1), PAGE_LEAD),
      `top ${(await pageTop(p1)).toFixed(1)} px, marks ${await probe(() => JSON.stringify(Object.keys(localStorage).filter((k) => k.startsWith('pdf2html-marks')).map((k) => localStorage.getItem(k))))}`);

    await blurToDocument();
    await page.keyboard.press('e');
    await settle();
    record('e lands the next page at the lead', near(await pageTop(p1 + 1), PAGE_LEAD), `top ${(await pageTop(p1 + 1)).toFixed(1)} px`);
    await page.keyboard.press('3');
    await page.keyboard.press('q');
    await settle();
    record('3q steps back three pages', near(await pageTop(p1 - 2), PAGE_LEAD), `top ${(await pageTop(p1 - 2)).toFixed(1)} px`);

    // Chromium adds what a running smooth scroll has yet to report to a jump.
    const landed = [];
    for (const gliding of [60, 120, 180, 240]) {
      await blurToDocument();
      await page.keyboard.press('Space');
      await page.waitForTimeout(gliding);
      // With the next shortcut's modifier already on its way.
      await Promise.all([page.keyboard.press('e'), page.keyboard.press('Control')]);
      await settle();
      landed.push(await probe((lead) => {
        const p = window.__probe, tops = p.pages.map((pf) => p.pageTop(pf));
        return Math.round(tops.reduce((a, b) => Math.abs(b - lead) < Math.abs(a - lead) ? b : a) - lead);
      }, PAGE_LEAD));
    }
    record('a jump during a smooth scroll lands the page at the lead', landed.every((off) => Math.abs(off) <= TOL),
      `off by ${landed.join(', ')} px`);

    // Back to where the page already is: nothing to glide over. Exactly nothing
    // on a page that starts at a whole pixel, and a frame's own time can be
    // before the key press that it follows.
    const stayed = [];
    await palette('zoom 1');
    const whole = await probe(() => {
      const p = window.__probe;
      return 1 + p.pages.findIndex((pf, i) => i > 0 && (p.pageTop(pf) + p.pc.scrollTop) % 1 === 0);
    });
    await palette(String(whole));
    await palette('mark z');
    await probe(() => { const now = performance.now.bind(performance); performance.now = () => now() + 50; });
    for (let i = 0; i < 3; i++) { await palette('jump z'); stayed.push(Math.round(await pageTop(whole) - PAGE_LEAD)); }
    await probe(() => { delete performance.now; });
    await palette('zoom auto');
    record('a jump to the place on screen stays there', whole > 1 && stayed.every((off) => Math.abs(off) <= TOL),
      `page ${whole} off by ${stayed.join(', ')} px`);
    // Space again before the last screen has gone by, and Space held down.
    const screens = async (press) => {
      await palette(String(pick(20)));
      await blurToDocument();
      const from = await probe(() => window.__probe.pc.scrollTop);
      await press();
      await settle();
      return probe((from) => { const { pc } = window.__probe; return +((pc.scrollTop - from) / (pc.clientHeight * 0.9)).toFixed(2); }, from);
    };
    const twice = await screens(async () => { await page.keyboard.press('Space'); await page.waitForTimeout(120); await page.keyboard.press('Space'); });
    record('Space twice moves two screens', near(twice, 2, 0.01), `${twice} screens`);
    const held = await screens(async () => { for (let i = 0; i < 8; i++) { await page.keyboard.down('Space'); await page.waitForTimeout(30); } await page.keyboard.up('Space'); });
    record('Space held for eight repeats moves eight screens', near(held, 8, 0.01), `${held} screens`);

    // Chapter navigation lands on the outline destination.
    const chapter = await probe(() => {
      const p = window.__probe;
      const links = p.outlineLinks();
      return links.length > 3 ? { idx: Math.floor(links.length / 2), text: links[Math.floor(links.length / 2)].textContent.trim() } : null;
    });
    if (chapter) {
      await palette('chapter ' + chapter.text);
      const hit = await probe((i) => window.__probe.destY(window.__probe.outlineLinks()[i]), chapter.idx);
      record(':chapter lands its heading at the viewport top', hit && (hit.atEnd || near(hit.y, 0, 2)),
        hit ? `${hit.page} destination at ${hit.y.toFixed(1)} px` : 'no destination');
      await blurToDocument();
      await page.keyboard.press('c');
      await settle();
      const next = await probe((i) => {
        const p = window.__probe;
        const links = p.outlineLinks();
        const cur = links[i];
        const curPage = parseInt(cur.getAttribute('href').slice(3), 16);
        const nxt = links.slice(i + 1).find((a) => parseInt(a.getAttribute('href').slice(3), 16) > curPage);
        return nxt ? p.destY(nxt) : null;
      }, chapter.idx);
      record('c lands the next chapter heading at the viewport top', !next || next.atEnd || near(next.y, 0, 2),
        next ? `${next.page} destination at ${next.y.toFixed(1)} px` : 'no later chapter');

      await page.keyboard.press('Meta+k');
      await page.waitForSelector('#pdf2html-finder-input');
      await page.keyboard.type(chapter.text);
      await page.keyboard.press('Enter');
      await page.waitForTimeout(150);
      await settle();
      const finderHit = await probe((i) => window.__probe.destY(window.__probe.outlineLinks()[i]), chapter.idx);
      record('Cmd-K outline pick lands its heading at the viewport top', finderHit && (finderHit.atEnd || near(finderHit.y, 0, 2)),
        finderHit ? `${finderHit.page} destination at ${finderHit.y.toFixed(1)} px` : 'no destination');
    }

    // Resume: leave the reader on a page, reload, expect that page at the lead.
    const p3 = pick(77, 3);
    await palette(String(p3));
    await page.waitForTimeout(700);
    await load();
    await page.waitForTimeout(300);
    record('reload resumes the saved page at the lead', near(await pageTop(p3), PAGE_LEAD), `p.${p3} top ${(await pageTop(p3)).toFixed(1)} px`);

    // A new fit moves the page and not the reader: another tab may have read on.
    const savedAt = () => probe(() => JSON.parse(Object.entries(localStorage).find(([k]) => k.startsWith('pdf2html-position:'))[1]).ts);
    await page.waitForTimeout(500);
    const [readAt, wide] = [await savedAt(), await probe(() => window.__probe.zoomVar())];
    await page.setViewportSize({ width: 700, height: VIEWPORT.height });
    const fitted = await until(() => probe(() => window.__probe.zoomVar()), (z) => z < wide - 0.01);
    await page.waitForTimeout(600);
    record('resizing the window is not saved as reading', fitted < wide - 0.01 && await savedAt() === readAt, `zoom ${wide.toFixed(3)} -> ${fitted.toFixed(3)}`);
    await page.setViewportSize(VIEWPORT);
  }

  // ====================================================================== sidebar
  if (run('sidebar')) {
    // The title in a PDF's own data is often its author's file name.
    await page.route('**/meta.json', async (route) => {
      const answer = await route.fetch();
      await route.fulfill({ response: answer, json: { ...await answer.json(), title: 'Microsoft Word - draft2.doc' } });
    });
    await load({ reset: true });
    const author = page.waitForResponse('**/meta.json');
    await page.keyboard.press('Meta+b');
    await author;
    await page.waitForTimeout(500);
    const names = await probe(() => [document.title, document.querySelector('#pdf2html-sidebar-head .doc-title').textContent]);
    await page.unroute('**/meta.json');
    record('the sidebar names the document as the tab does', names[0] === names[1], JSON.stringify(names));
    await probe(() => { document.title = 'Renamed'; });
    await settle();
    const renamed = await probe(() => document.querySelector('#pdf2html-sidebar-head .doc-title').textContent);
    record('the sidebar follows a rename', renamed === 'Renamed', renamed);
    await probe((title) => { document.title = title; }, names[0]);
    const hasOutline = (await probe(() => window.__probe.outlineLinks().length)) > 2;
    // Outline tab: Ctrl-j twice, Enter.
    await page.locator('[data-tab=outline]').click();
    await page.keyboard.press('Control+j');
    await page.keyboard.press('Control+j');
    const selected = await probe(() => {
      const s = document.querySelector('#outline a.pdf2html-selected');
      return s ? window.__probe.outlineLinks().indexOf(s) : -1;
    });
    await page.keyboard.press('Enter');
    await page.waitForTimeout(150);
    await settle();
    const outlineCommit = await probe((i) => {
      const p = window.__probe;
      const link = p.outlineLinks()[i];
      return { dest: link ? p.destY(link) : null, active: p.activeOutline().map((a) => a.textContent.trim()) };
    }, selected);
    if (!hasOutline) {
      record('outline Enter lands the entry heading at the viewport top', true, 'skipped: no outline');
    } else {
      record('outline Enter lands the entry heading at the viewport top',
        !!outlineCommit.dest && (outlineCommit.dest.atEnd || near(outlineCommit.dest.y, 0, 2)),
        outlineCommit.dest ? `${outlineCommit.dest.page} destination at ${outlineCommit.dest.y.toFixed(1)} px` : `selected index ${selected}`);
      record('exactly one outline row is active', outlineCommit.active.length === 1, JSON.stringify(outlineCommit.active));
    }

    // Thumbnails tab: from the current page, Ctrl-j twice, Enter.
    await page.keyboard.press('Control+ArrowRight');
    await page.waitForTimeout(200);
    const start = await probe(() => window.__probe.mostVisible());
    await page.keyboard.press('Control+j');
    await page.keyboard.press('Control+j');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(150);
    await settle();
    const thumbTop = await probe((n) => window.__probe.pageTop(window.__probe.page(n)), start + 2);
    record('thumbnail Enter lands the page at the lead', near(thumbTop, PAGE_LEAD), `p.${start + 2} top ${thumbTop.toFixed(1)} px`);

    const thumbPage = pick(9, 3);
    await probe((n) => document.querySelector(`.pdf2html-thumb[data-page="${n}"]`).click(), thumbPage);
    await page.waitForTimeout(150);
    await settle();
    const clickTop = await probe((n) => window.__probe.pageTop(window.__probe.page(n)), thumbPage);
    record('thumbnail click lands the page at the lead', near(clickTop, PAGE_LEAD), `p.${thumbPage} top ${clickTop.toFixed(1)} px`);

    // A plain scroll afterwards still drives a single active outline row.
    await probe((n) => window.__probe.scrollToPage(n, 0.1), pick(200, 1));
    await page.waitForTimeout(300);
    const afterScroll = await probe(() => window.__probe.activeOutline().length);
    if (hasOutline) record('outline highlight stays single after scrolling', afterScroll === 1, `${afterScroll} active`);

    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    record('Esc closes the sidebar', !(await probe(() => document.body.classList.contains('sidebar-shown'))));

    // A web PDF that changes keeps its address and hash; only its data is new.
    if (process.env.PDFV_SYNTHETIC === '1') {
      const file = path.join(process.env.PDF_VIEWER_CACHE_DIR, /\/r\/([a-f0-9]+)\//.exec(URL)[1], 'meta.json');
      const header = async () => {
        await load();
        const answer = page.waitForResponse('**/meta.json');
        await page.keyboard.press('Meta+b');
        await (await answer).finished();
        return until(() => probe(() => document.querySelector('#pdf2html-sidebar-head .doc-meta').textContent), Boolean, 3000);
      };
      const before = await header();
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), author: 'A. Newer', pages: 7 }));
      const after = await header();
      record('the sidebar names the author and pages of a PDF that has changed', before !== after && after === 'A. Newer · 7 pages', JSON.stringify([before, after]));
    }
  }

  // ======================================================================== focus
  if (run('focus')) {
    const open = (id) => probe((id) => !!document.getElementById(id), id);
    const now = () => probe(() => ({ top: Math.round(window.__probe.pc.scrollTop),
      row: document.querySelector('#outline a.pdf2html-selected')?.textContent.trim(), tab: document.body.dataset.sidebarTab }));
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    // The sidebar open and in scope, on the outline, with the page at its top.
    const start = async () => {
      await load({ reset: true });
      await page.keyboard.press('Meta+b');
      await page.waitForTimeout(500);
      return now();
    };
    if (true) {
      const closed = [];
      for (const [button, id, close] of [[':not(.icon-only)', 'pdf2html-settings', () => page.keyboard.press('Escape')],
        ['.icon-only', 'pdf2html-cheatsheet', () => page.mouse.click(VIEWPORT.width - 20, 20)]]) {
        await start();
        await page.locator('.pdf2html-sidebar-footer-btn' + button).click();
        const shown = await open(id);
        await close();
        await settle();
        closed.push(shown && !await open(id));
      }
      record('Settings and the cheatsheet close after the sidebar button that opened them', closed.every(Boolean), closed.join());
      await start();
      await probe(() => window.__probe.outlineLinks()[2].focus());
      const before = await now();
      await page.keyboard.press('Meta+Comma');
      await page.keyboard.press('Escape');
      await settle();
      record('closing Settings does not follow the focused outline link', !await open('pdf2html-settings') && (await now()).top === before.top, JSON.stringify([before, await now()]));
    }
    {
      const before = await start();
      await palette('set');
      const shown = await open('pdf2html-settings');
      await page.keyboard.press('Escape');
      await page.keyboard.press('ArrowDown');
      await settle();
      const after = await now();
      record('after :set the sidebar has the arrow keys again', shown && after.top === before.top && after.row !== before.row, JSON.stringify([before, after]));
    }
    for (const [key, id] of [['Meta+Comma', 'pdf2html-settings'], ['?', 'pdf2html-cheatsheet']]) {
      const before = await start();
      await page.keyboard.press(key);
      const shown = await open(id);
      for (const press of ['ArrowDown', 'ArrowDown', 'Enter', 'ArrowRight']) await page.keyboard.press(press);
      await settle();
      record(`keys leave the sidebar alone while ${id.slice(9)} is open`, shown && same(before, await now()), JSON.stringify([before, await now()]));
    }
    {
      await start();
      const link = page.locator('#pf1 a.l[data-reader-dest]');
      if (await link.count()) {
        await link.first().click();
        await settle();
        const before = await now();
        await page.keyboard.press('ArrowDown');
        await settle();
        const after = await now();
        record('the page has the arrow keys after a click on its link', near(after.top - before.top, 60) && after.row === before.row, JSON.stringify([before, after]));
      }
    }
    {
      await load({ reset: true });
      await page.keyboard.press('Meta+Comma');
      await page.locator('#pdf2html-settings input[type=range]').first().click();
      await page.keyboard.press('Escape');
      record('Esc closes Settings after a slider was used', !await open('pdf2html-settings'));
    }
  }

  // ===================================================================== commands
  if (run('commands')) {
    await load({ reset: true });
    await palette('cursorpin');
    const pin = await probe(() => ({
      stored: localStorage.getItem('pdf2html-pinned'),
      css: document.getElementById('page-container').style.getPropertyValue('--pdf2html-scrolloff'),
    }));
    record(':cursorpin toggles pin-to-center off', pin.stored === '0' && pin.css.trim() === '25%', JSON.stringify(pin));
    await palette('so 10');
    const so = await probe(() => ({
      stored: localStorage.getItem('pdf2html-scrolloff'),
      css: document.getElementById('page-container').style.getPropertyValue('--pdf2html-scrolloff'),
    }));
    record(':so 10 sets the scrolloff band', so.stored === '0.1' && so.css.trim() === '10%', JSON.stringify(so));
    await palette('counter');
    record(':counter shows the page counter', !(await probe(() => document.body.classList.contains('pageno-hidden'))));
    await palette('case');
    record(':case turns case-sensitive search on', (await probe(() => localStorage.getItem('pdf2html-search-case'))) === '1');
    await palette('zoom 1.5');
    await load();
    record(':zoom persists per document', near(await probe(() => window.__probe.zoomVar()), 1.5, 0.001));

    const yankPage = pick(30, 2);
    await probe((n) => window.__probe.scrollToPage(n, 0.2), yankPage);
    await page.waitForTimeout(300);
    await palette('yank ref');
    const clip = await probe(() => window.__probe.clips.slice(-1)[0] || '');
    record(':yank ref copies chapter and page', clip.endsWith('p. ' + yankPage)
      && (/^\S.* · p\. \d+$/.test(clip) || !await probe(() => window.__probe.outlineLinks().length)), JSON.stringify(clip));

    if (process.env.PDFV_SYNTHETIC === '1') {
      await palette('link');
      const source = await until(() => probe(() => window.__probe.clips.slice(-1)[0] || ''), (text) => text !== clip);
      record(':link copies the recorded source', source.endsWith('/fixture.pdf'), JSON.stringify(source));
    }

    // A short or complete name runs the command it names, not a longer one
    // that begins the same.
    await palette(String(pick(20)));
    const from = await probe(() => Number(document.getElementById('pdf2html-pageno-current').textContent));
    await palette('p ' + pick(12));
    record(':p N goes to the page', (await probe(() => Number(document.getElementById('pdf2html-pageno-current').textContent))) === pick(12), `from ${from}`);
    await palette('f');
    const fingers = await probe(() => ({ toast: document.getElementById('pdf2html-toast')?.textContent || '',
      page: Number(document.getElementById('pdf2html-pageno-current').textContent) }));
    record(':f does not travel the jump history', fingers.page === pick(12) && !/forward/i.test(fingers.toast), JSON.stringify(fingers));
    await page.keyboard.press('Escape');
    if (process.env.PDFV_SYNTHETIC === '1') {
      const left = [];
      await page.route('**/entry/*/disabled', (route) => { left.push('disable'); return route.abort(); });
      await page.evaluate(() => { window.__opened = []; window.open = (u) => { window.__opened.push(u); return null; }; });
      const chapterOf = () => probe(() => Number(document.getElementById('pdf2html-pageno-current').textContent));
      await palette('5');
      const before = await chapterOf();
      await palette('n');
      const next = await chapterOf();
      record(':n goes to the next chapter', next > before && !left.length, JSON.stringify({ before, next, left }));
      await palette('p');
      const prev = await chapterOf();
      const opened = await page.evaluate(() => window.__opened);
      record(':p goes to the previous chapter', prev < next && !opened.length, JSON.stringify({ next, prev, opened }));
      await palette('pin');
      record(':pin drops a pin and leaves the sidebar alone', await probe(() =>
        document.querySelectorAll('.pdf2html-pin-row').length === 1 && !document.body.classList.contains('sidebar-shown')));
      await palette(String(pick(40)));
      await palette('pin 1');
      record(':pin N goes back to the pin', (await chapterOf()) === prev, String(await chapterOf()));
      await palette('unpin 1');
      const tabbed = [];
      for (const name of ['f', 'pin']) {
        await blurToDocument();
        await page.keyboard.press(':');
        await page.locator('#pdf2html-palette-input').fill(name);
        await page.keyboard.press('Tab');
        tabbed.push(await page.locator('#pdf2html-palette-input').inputValue());
        await page.keyboard.press('Escape');
      }
      record('Tab completes a name typed in full', tabbed.join() === 'finger,pin', tabbed.join());
      await page.unroute('**/entry/*/disabled');
    }

    // Settings modal reflects and edits the same preferences.
    await blurToDocument();
    await page.keyboard.press('Meta+Comma');
    await page.waitForSelector('#pdf2html-settings');
    const settings = await probe(() => ({
      zoom: document.querySelector('#pdf2html-settings input[type=range]').value,
      switches: Array.from(document.querySelectorAll('#pdf2html-settings .pdf2html-switch')).map((s) => s.getAttribute('aria-checked')),
    }));
    record('settings show the effective zoom', settings.zoom === '1.5', JSON.stringify(settings));
    await probe(() => {
      const rows = Array.from(document.querySelectorAll('#pdf2html-settings .pdf2html-settings-row'));
      const row = rows.find((r) => /Case-sensitive/.test(r.textContent));
      row.querySelector('.pdf2html-switch').click();
    });
    record('settings switch writes the preference', (await probe(() => localStorage.getItem('pdf2html-search-case'))) === '0');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    record('Esc closes settings', !(await probe(() => !!document.getElementById('pdf2html-settings'))));

    // Cheatsheet lists every palette command and no removed ones.
    await page.keyboard.press('?');
    await page.waitForSelector('#pdf2html-cheatsheet');
    const sheet = await probe(() => document.getElementById('pdf2html-cheatsheet').textContent);
    const names = ['page', 'chapter', 'next', 'prev', 'mark', 'jump', 'clear', 'open', 'rename', 'path',
      'disable', 'delete', 'pin', 'scrolloff', 'yank', 'finger', 'counter', 'case', 'zoom', 'set', 'help'];
    const missing = names.filter((n) => sheet.indexOf(':' + n) === -1);
    const stale = [':buffer', ':all', 'render-all'].filter((s) => sheet.indexOf(s) !== -1);
    record('cheatsheet lists every command', missing.length === 0, missing.length ? `missing ${missing.join(' ')}` : '');
    record('cheatsheet lists no removed commands', stale.length === 0, stale.join(' '));
    await page.keyboard.press('Escape');

    // A preference changed in one tab holds in the others.
    await load({ reset: true });
    const other = await context.newPage();
    await other.goto(URL, { waitUntil: 'load' });
    await other.waitForSelector('#pdf2html-pageno-current', { state: 'attached', timeout: patient(30000) });
    const tabs = async () => {
      const read = (tab) => tab.evaluate(() => [document.body.classList.contains('pageno-hidden'),
        document.getElementById('page-container').style.getPropertyValue('--pdf2html-scrolloff').trim()].join());
      return [await read(page), await read(other)];
    };
    const agree = () => until(tabs, ([a, b]) => a === b, 3000);
    await palette('counter');
    const shownInBoth = await agree();
    await other.keyboard.press('Meta+Shift+Period');
    const hiddenInBoth = await agree();
    await palette('cursorpin');
    const band = await agree();
    record('a preference changed in one tab holds in the other', shownInBoth.join(' ') === 'false,50% false,50%'
      && hiddenInBoth.join(' ') === 'true,50% true,50%' && band.join(' ') === 'true,25% true,25%', JSON.stringify([shownInBoth, hiddenInBoth, band]));
    await other.close();
  }

  if (run('selection')) {
    await load({reset: true});
    if (await page.evaluate(() => document.documentElement.dataset.pdf2htmlRepresentation === 'raster-v1')) await require('./verify-reader-selection.cjs')(page, BASE, record);
  }

  // ==================================================================== quick open
  if (run('quickopen')) {
    const other = process.env.PDFV_OTHER_URL || null;
    const scrollTop = () => probe(() => window.__probe.pc.scrollTop);
    const pageTop = (n) => probe((n) => window.__probe.pageTop(window.__probe.page(n)), n);
    const frames = () => probe(() => window.__probe.frames());
    const panel = () => probe(() => {
      const bg = document.getElementById('pdf2html-finder');
      if (!bg) return null;
      const rows = Array.from(bg.querySelectorAll('.pdf2html-finder-row')).map((r) => ({
        kind: r.dataset.kind, text: r.querySelector('.primary').textContent,
        secondary: (r.querySelector('.secondary') || {}).textContent || '', hint: r.querySelector('.hint').textContent,
        active: r.classList.contains('active'), marked: !!r.querySelector('mark'),
        indent: parseFloat(r.querySelector('.text').style.paddingLeft) || 0 }));
      return { mode: bg.querySelector('.pdf2html-finder').dataset.mode, rows,
        active: rows.find((r) => r.active) || null,
        heads: Array.from(bg.querySelectorAll('.pdf2html-finder-group')).map((h) => h.textContent),
        empty: (bg.querySelector('.pdf2html-finder-empty') || {}).textContent || '',
        foot: bg.querySelector('.pdf2html-finder-foot').textContent,
        chip: bg.querySelector('.pdf2html-finder-chip').hidden ? '' : bg.querySelector('.pdf2html-finder-chip').textContent,
        focused: document.activeElement === document.getElementById('pdf2html-finder-input') };
    });
    async function quick(key, text) {
      await page.keyboard.press(key);
      await page.waitForSelector('#pdf2html-finder-input', { timeout: patient(3000) });
      if (text) await page.keyboard.type(text);
      await page.waitForTimeout(60);
      await frames();
      return panel();
    }
    async function press(key) { await page.keyboard.press(key); await page.waitForTimeout(40); await frames(); await frames(); }

    if (other) {
      // Read the other document first, so it is the previous one here.
      await page.goto(other, { waitUntil: 'load' });
      await page.waitForSelector('#pdf2html-pageno-current', { state: 'attached', timeout: patient(30000) });
      await page.waitForTimeout(300);
    }
    await load({ reset: true });
    const startTop = await scrollTop();
    await palette(String(pick(9)));
    await probe(() => { const p = window.__probe; p.pc.scrollTop += 137.25; });
    await settle();
    const origin = await scrollTop();

    let s = await quick('Meta+o');
    record('⌘O opens on the current section', s && s.mode === 'sections' && s.focused && s.active && /Results/.test(s.active.text),
      s && s.active ? s.active.text : JSON.stringify(s));
    record('⌘O lists sections with page numbers on the right', s.rows.filter((r) => r.kind === 'section').every((r) => /^p\. \d+$/.test(r.hint)));
    record('the footer shows only keys that apply', !/Tab|scope/.test(s.foot) && /Move/.test(s.foot) && /⌘P/.test(s.foot.replace(/\s/g, '')), s.foot);
    await press('Control+j');
    const previewTop = await scrollTop();
    s = await panel();
    record('moving the selection previews the section behind the panel', s && Math.abs(previewTop - origin) > 50 && /Discussion/.test(s.active.text),
      `${origin.toFixed(1)} → ${previewTop.toFixed(1)} (${s && s.active && s.active.text})`);
    const shown = await probe(() => {
      const p = window.__probe;
      const a = p.outlineLinks().find((l) => /Discussion/.test(l.textContent));
      const d = a && p.destY(a);
      const below = document.querySelector('.pdf2html-finder').getBoundingClientRect().bottom - p.pc.getBoundingClientRect().top + 16;
      // A destination without a point previews at its page top (overlay-quickopen.js).
      const y = a && a.hasAttribute('data-reader-dest') ? d && d.y : p.pageTop(p.page(parseInt(a.getAttribute('href').slice(3), 16)));
      return a && { y, below, atEnd: d && d.atEnd };
    });
    record('the preview puts the heading just below the panel', shown && (shown.atEnd || near(shown.y, shown.below, 2)),
      shown ? `target at ${shown.y.toFixed(1)}, panel bottom + 16 at ${shown.below.toFixed(1)}` : 'none');
    await press('Escape');
    record('Esc after a preview restores the exact position', !(await panel()) && Math.abs((await scrollTop()) - origin) < 0.5,
      `${origin.toFixed(2)} vs ${(await scrollTop()).toFixed(2)}`);

    // Under Vimium, Escape only blurs the field: the same restore.
    await quick('Meta+o');
    await press('Control+k');
    await probe(() => document.activeElement.blur());
    await page.waitForTimeout(80);
    record('focus leaving the field (Vimium Esc) closes and restores', !(await panel()) && Math.abs((await scrollTop()) - origin) < 0.5);

    // Enter commits from the reader's own position: one history entry.
    await quick('Meta+o');
    await press('ArrowDown');
    await press('Enter');
    await settle();
    const landed = await probe(() => {
      const p = window.__probe;
      const a = p.outlineLinks().find((l) => /Discussion/.test(l.textContent));
      return a ? p.destY(a) : null;
    });
    record('Enter lands the section heading at the viewport top', landed && (landed.atEnd || near(landed.y, 0, 2)),
      landed ? `${landed.page} at ${landed.y.toFixed(1)} px` : 'no destination');
    await blurToDocument();
    await press('Meta+z'); await settle();
    const back1 = await scrollTop();
    await press('Meta+z'); await settle();
    const back2 = await scrollTop();
    record('Enter records one history entry: ⌘Z returns to where the reader was', Math.abs(back1 - origin) < 2, `${back1.toFixed(1)} vs ${origin.toFixed(1)}`);
    record('the previews recorded none: the next ⌘Z is the jump before', Math.abs(back2 - startTop) < 2, `${back2.toFixed(1)} vs ${startTop.toFixed(1)}`);

    // Digits mean a page; one past the end offers none.
    s = await quick('Meta+o', String(pick(42)));
    record('digits offer "Go to page N" first', s.rows[0] && s.rows[0].kind === 'goto' && s.rows[0].text === 'Go to page ' + pick(42) && s.rows[0].active,
      JSON.stringify(s.rows[0]));
    await press('Enter'); await settle();
    record('Go to page lands the page top at the lead', near(await pageTop(pick(42)), PAGE_LEAD), `${(await pageTop(pick(42))).toFixed(1)} px`);
    s = await quick('Meta+o', String(total + 1));
    record('a page past the end is not offered', !s.rows.some((r) => r.kind === 'goto') && /No page/.test(s.empty), s.empty);
    await press('Escape');

    // Fuzzy matching on titles, with the matched characters tinted.
    s = await quick('Meta+o', 'dscs');
    record('fuzzy section match ranks the right section first', s.rows[0] && /Discussion/.test(s.rows[0].text) && s.rows[0].marked, JSON.stringify(s.rows[0]));
    await press('Escape');

    // Pressing the same key closes; another key switches in place.
    await quick('Meta+o');
    await probe(() => { document.getElementById('pdf2html-finder').__same = 1; });
    await press('Meta+p');
    const switched = await probe(() => { const bg = document.getElementById('pdf2html-finder'); return bg && bg.__same === 1 && bg.querySelector('.pdf2html-finder').dataset.mode; });
    record('another quick-open key switches the open panel in place', switched === 'documents', String(switched));
    await press('Meta+p');
    record('the same key again closes the panel', !(await panel()));

    // ⌘K: prefixes narrow; Tab moves the selection; no match offers Find.
    s = await quick('Meta+k', '>zoo');
    record('> narrows ⌘K to commands', s.chip === 'Commands' && s.rows.length > 0 && s.rows.every((r) => r.kind === 'cmd') && s.rows[0].text === ':zoom',
      JSON.stringify(s.rows.slice(0, 2)));
    await press('Escape');
    s = await quick('Meta+k', '@res');
    record('@ narrows ⌘K to sections', s.chip === 'Sections' && s.rows.length > 0 && s.rows.every((r) => r.kind === 'section'), JSON.stringify(s.rows.map((r) => r.kind)));
    await press('Escape');
    s = await quick('Meta+k', '#12');
    record('# and a number go to that page', s.rows[0] && s.rows[0].kind === 'goto' && /12$/.test(s.rows[0].text));
    await press('Escape');
    s = await quick('Meta+k', '>');
    const firstActive = s.active && s.active.text;
    await press('Tab');
    const afterTab = await panel();
    record('Tab moves the selection like ↓ (no scope cycling)', afterTab && afterTab.mode === 'all' && afterTab.active && afterTab.active.text !== firstActive,
      `${firstActive} → ${afterTab && afterTab.active && afterTab.active.text}`);
    await press('Escape');
    s = await quick('Meta+k', 'zymurgical');
    record('no matching section offers "Find" in this document', s.rows.length && s.rows[s.rows.length - 1].kind === 'find', JSON.stringify(s.rows.map((r) => r.kind)));
    for (let i = 1; i < s.rows.length; i++) await press('ArrowDown');
    await press('Enter');
    await page.waitForTimeout(150);
    const found = await probe(() => ({ bar: (document.getElementById('pdf2html-search-input') || {}).value || '',
      count: (document.getElementById('pdf2html-search-count') || {}).textContent || '' }));
    record('Find opens the / search with that text', found.bar === 'zymurgical' && /\/ [1-9]/.test(found.count), JSON.stringify(found));
    await press('Escape');

    if (process.env.PDFV_SYNTHETIC === '1' && total > 20) {
      await page.waitForFunction(() => !document.querySelector('.pf[data-reader-pending]'));
      const saved = await scrollTop();
      const destination = Math.floor(total * .83);
      const query = 'Line 37 of page ' + destination + ':';
      await quick('Meta+k', query);
      record('typing a distant find leaves the reading position alone', Math.abs(await scrollTop() - saved) < .5);
      await press('Enter');
      const hit = await page.evaluate(() => {
        const marks = CSS.highlights.get('pdf2html-search-hit');
        const range = marks && [...marks][0];
        if (!range) return null;
        const r = range.getBoundingClientRect();
        return { text: range.toString(), visible: r.top >= 0 && r.bottom <= innerHeight && r.width > 0,
          page: parseInt(range.startContainer.parentElement.closest('.pf').dataset.pageNo, 16) };
      });
      record('distant find highlights the requested words in view on the correct page',
        hit && hit.text === query && hit.visible && hit.page === destination, JSON.stringify(hit));
      await press('Escape');
      await blurToDocument();
      await press('Meta+z');
      await settle();
      record('one undo returns from the distant find to the exact position', Math.abs(await scrollTop() - saved) < .5);
    }

    // Marks are listed first in ⌘O.
    await palette('mark q');
    s = await quick('Meta+o');
    record('⌘O lists saved marks first, under their own heading', s.heads[0] === 'Marks' && s.rows[0].kind === 'mark', JSON.stringify(s.heads));
    await press('Escape');

    // Click outside closes and restores.
    const before = await scrollTop();
    await quick('Meta+o');
    await press('ArrowDown');
    await page.mouse.click(10, VIEWPORT.height - 10);
    await page.waitForTimeout(80);
    record('a click outside closes and restores', !(await panel()) && Math.abs((await scrollTop()) - before) < 0.5);

    // With the sidebar open the same keys work and land the same way.
    await blurToDocument();
    await page.keyboard.press('Meta+b'); await page.waitForTimeout(500);
    await quick('Meta+o', 'methods');
    await press('Enter'); await settle();
    const withSidebar = await probe(() => {
      const p = window.__probe;
      const a = p.outlineLinks().find((l) => /Methods/.test(l.textContent));
      return a ? p.destY(a) : null;
    });
    record('⌘O works with the sidebar open', withSidebar && near(withSidebar.y, 0, 2), withSidebar ? withSidebar.y.toFixed(1) : 'none');
    await blurToDocument();
    await page.keyboard.press('Meta+b'); await page.waitForTimeout(300);

    // :print and ⌥⌘P open the source PDF's print page in a new tab.
    // Headless Chromium does not report a PDF tab as a page, so the check is
    // the call the overlay makes.
    await probe(() => {
      const open = window.__open = window.open;
      window.__opened = [];
      window.open = function (url, target) { window.__opened.push([url, target]); const w = open.apply(window, arguments); if (w) w.close(); return w; };
    });
    await palette('print');
    await blurToDocument();
    await page.keyboard.press('Meta+Alt+KeyP');
    const opened = await probe(() => { const o = window.__opened; window.open = window.__open; return o; });
    record(':print and ⌥⌘P print the source PDF from a new tab', opened.length === 2
      && opened.every((o) => /^\/print\?hash=[a-f0-9]+$/.test(o[0]) && o[1] === '_blank'), JSON.stringify(opened));
    await page.emulateMedia({ media: 'print' });
    const printed = await probe(() => Array.from(document.body.children)
      .filter((n) => getComputedStyle(n).display !== 'none' && n.getClientRects().length).map((n) => n.id || n.tagName));
    await page.emulateMedia({ media: null });
    record('a page printed from the browser menu has no controls', printed.join() === 'page-container', printed.join());

    if (other) {
      s = await quick('Meta+p');
      record('⌘P opens on the previous document', s.active && s.active.kind === 'doc' && s.heads[0] === 'Previous' && /Plain fixture/.test(s.active.text),
        JSON.stringify(s.active));
      record('document rows show pages and when they were read', /\d+ pages/.test(s.active.hint) && /(now|ago|yesterday)/.test(s.active.hint), s.active.hint);
      record('the current document is not listed', !s.rows.some((r) => /Overlay regression fixture/.test(r.text)));
      await Promise.all([page.waitForURL((u) => u.href.indexOf(other.split('?')[0]) === 0, { timeout: patient(15000) }), page.keyboard.press('Enter')]);
      record('⌘P then Enter reaches the previous document', page.url().indexOf(other.split('?')[0]) === 0, page.url());
      await page.waitForSelector('#pdf2html-pageno-current', { state: 'attached', timeout: patient(30000) });
      await page.waitForFunction(() => document.documentElement.dataset.readerText === 'complete', null, { timeout: patient(60000) });
      await page.evaluate(installProbe);
      s = await quick('Meta+o');
      record('⌘O on a document without an outline lists its pages', s.rows.length > 0 && s.rows.every((r) => r.kind === 'page')
        && /Page 1 heading/.test(s.rows[0].text) && s.rows[0].hint === 'p. 1', JSON.stringify(s.rows[0]));
      await press('Escape');
      s = await quick('Meta+p');
      record('⌘P from there offers the first document as previous', s.active && /Overlay regression fixture/.test(s.active.text), s.active && s.active.text);
      await press('Escape');
      await load();
    }
  }

  // ======================================================================= search
  if (run('search')) {
    await load({ reset: true, prefs: { 'pdf2html-pinned': '0', 'pdf2html-scrolloff': '0.25' } });
    const word = await probe(async (n) => {
      const p = window.__probe;
      const lines = Array.from(p.page(n).querySelectorAll('.t'));
      const t = lines.find((e) => /[A-Za-zæøå]{7,}/.test(e.textContent));
      const w = t.textContent.match(/[A-Za-zæøå]{7,}/)[0];
      p.pc.scrollTop += t.getBoundingClientRect().top - p.pc.getBoundingClientRect().top - (p.pc.clientHeight - 40);
      await p.settle();
      return w;
    }, pick(14, 1));
    await blurToDocument();
    await page.keyboard.press('/');
    await page.waitForSelector('#pdf2html-search-input');
    await page.keyboard.type(word);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(150);
    await settle();
    const hit = await probe(() => {
      const pc = window.__probe.pc;
      const sel = getSelection();
      const r = sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null;
      return { y: r && r.top - pc.getBoundingClientRect().top, h: pc.clientHeight, text: sel.toString() };
    });
    record('search Enter selects a hit inside the scrolloff band',
      hit.y !== null && hit.y >= hit.h * 0.25 - 2 && hit.y <= hit.h * 0.75 + 2,
      `"${hit.text}" at ${hit.y && hit.y.toFixed(1)} of ${hit.h}`);
    await page.keyboard.press('n');
    await settle();
    const count = await probe(() => {
      return { text: getSelection().toString(), entered: document.body.classList.contains('pdf2html-search-entered') };
    });
    record('n moves to another hit', count.entered && count.text.toLowerCase() === word.toLowerCase(), JSON.stringify(count));
    await page.keyboard.press('Escape');
    // Typeset text has ’ and “ where a keyboard types ' and ".
    const quoted = await probe(() => {
      const p = window.__probe;
      const box = p.pc.getBoundingClientRect();
      const line = Array.from(p.pc.querySelectorAll('.t')).find((e) => {
        const r = e.getBoundingClientRect();
        return r.height && r.top > box.top + 100 && r.bottom < box.bottom - 100;
      });
      line.textContent = 'the reader’s “own” note';
      return line.textContent;
    });
    await blurToDocument();
    await page.keyboard.press('/');
    await page.waitForSelector('#pdf2html-search-input');
    await page.keyboard.type('reader\'s "own"');
    await page.keyboard.press('Enter');
    await settle();
    const curly = await probe(() => getSelection().toString());
    record('straight quotes find the curly quotes of typeset text', curly === 'reader’s “own”', `${quoted} -> "${curly}"`);
    await page.keyboard.press('Escape');

    // Without a band a hit below the screen still has to come onto it.
    if (process.env.PDFV_SYNTHETIC === '1') {
      await palette('so 0');
      await probe(() => window.__probe.scrollToPage(14, -0.2));
      await blurToDocument();
      await page.keyboard.press('/');
      await page.waitForSelector('#pdf2html-search-input');
      await page.keyboard.type('Line 36 of page 14:');
      await page.keyboard.press('Enter');
      await settle();
      const low = await probe(() => {
        const r = getSelection().getRangeAt(0).getBoundingClientRect(), box = window.__probe.pc.getBoundingClientRect();
        return { text: getSelection().toString(), top: r.top - box.top, bottom: r.bottom - box.top, h: box.height };
      });
      record('with :so 0 a hit below the screen is scrolled into view', low.text.includes('Line 36') && low.top >= -1 && low.bottom <= low.h + 1, JSON.stringify(low));
    }
  }

  if (run('pins')) {
    await load({reset:true});
    await page.keyboard.press('Control+Shift+P');
    record('pin chord drops a numbered pin and toast', await page.locator('.pdf2html-pin-marker').count() === 1 && /Pin 1/.test(await page.locator('#pdf2html-toast').innerText()));
    const quote = await probe(() => {const t=document.querySelector('#pf1 .t'),r=document.createRange();r.selectNodeContents(t);getSelection().removeAllRanges();getSelection().addRange(r);return t.textContent.trim();});
    await page.keyboard.press('Control+Shift+P');
    await palette('pins');
    record('selection supplies a single-line pin title', (await page.locator('.pdf2html-pin-copy strong').nth(1).innerText()).includes(quote));
    await page.keyboard.press('Control+j'); await page.keyboard.press('Enter');
    record('Pins keyboard selector commits the second row', await page.locator('.pdf2html-pin-row').count()===2);
    await palette('unpin 2'); await page.keyboard.press('Escape');
    const before = await probe(() => window.__probe.anchor());
    await palette('page 8');
    await page.keyboard.press('Control+Shift+O'); await settle();
    const after = await probe(() => window.__probe.anchor());
    record('latest-pin chord restores exact anchor', before.id===after.id && near(before.frac,after.frac,.005));
    await page.keyboard.press('Meta+z'); await settle();
    record('pin jump records a single undo', await probe(() => window.__probe.mostVisible())===8);
    await palette('pins');
    record('Pins third tab shows thumbnail and remove control', await page.locator('.pdf2html-pin-jump img').count()===1 && await page.locator('.pdf2html-pin-remove').count()===1);
    if (process.env.PDFV_SCREENSHOTS) { await page.locator('.pdf2html-pin-jump').click(); await settle(); await page.waitForTimeout(500); await page.screenshot({path:process.env.PDFV_SCREENSHOTS+'/pins.png'}); }
    await palette('page 8');
    await page.keyboard.press('Control+Shift+O');
    await page.setViewportSize({ width: 900, height: VIEWPORT.height }); await settle();
    const marker = await until(() => probe(() => { window.__probe.pc.scrollLeft = 0; const m = document.querySelector('.pdf2html-pin-marker').getBoundingClientRect();
      return { shifted: document.body.classList.contains('pdf2html-page-shifted'), left: m.left, right: m.right,
        sidebar: document.getElementById('sidebar').getBoundingClientRect().right, page: window.__probe.pages[0].getBoundingClientRect().left }; }), (m) => m.shifted && m.right > 0, 3000);
    record('a pin keeps its marker between the sidebar and a shifted page', marker.shifted && marker.left >= marker.sidebar && marker.right > marker.left && marker.right <= marker.page, JSON.stringify(marker));
    await page.setViewportSize(VIEWPORT); await palette('page 8');
    await page.locator('.pdf2html-pin-remove').focus();
    await page.keyboard.press('Enter'); await settle();
    record('Enter on the remove control removes the pin', await page.locator('.pdf2html-pin-row').count()===0 && await probe(() => window.__probe.mostVisible())===8);
    await page.keyboard.press('Meta+b'); await page.keyboard.press('Control+Shift+P'); await palette('pins');
    await page.locator('.pdf2html-pin-remove').click();
    record('remove leaves an explanatory empty state', /:pin/.test(await page.locator('#pdf2html-pins').innerText()));
    if (process.env.PDFV_SCREENSHOTS) await page.screenshot({path:process.env.PDFV_SCREENSHOTS+'/pins-empty.png'});
    await page.keyboard.press('Escape');
    await palette('page 1'); await page.keyboard.press('Control+Shift+P');
    await page.waitForTimeout(1100);
    await probe(() => localStorage.clear());
    await page.reload(); await page.waitForSelector('.pdf2html-pin-marker');
    record('daemon restores pin after clearing localStorage', await page.locator('.pdf2html-pin-marker').count()===1);
    if (process.env.PDFV_SCREENSHOTS) await page.screenshot({path:process.env.PDFV_SCREENSHOTS+'/pin-marker.png'});

    await load({ reset: true });
    for (const key of ['Control', 'Shift', ...Array(8).fill('KeyP')]) await page.keyboard.down(key);
    for (const key of ['KeyP', 'Shift', 'Control']) await page.keyboard.up(key);
    record('holding the pin chord drops one pin', await page.locator('.pdf2html-pin-marker').count() === 1, `${await page.locator('.pdf2html-pin-marker').count()} pins`);
    // The last page's end cannot reach the top, so drop on earlier pages.
    const hidden = [];
    await palette('unpin 1');
    for (const [n, place] of [[2, 0.1], [3, 0.333], [4, 0.61], [5, 0.97], [6, 0.985], [7, 0.99], [8, 0.995]]) {
      await probe(([n, place]) => window.__probe.scrollToPage(n, place), [n, place]);
      await settle();
      await page.keyboard.press('Control+Shift+P');
    }
    const seen = (n) => probe((n) => { const m = document.querySelector(`.pdf2html-pin-marker[data-page="${n}"]`), r = m.getBoundingClientRect();
      return !m.hidden && r.top >= 0 && r.bottom <= innerHeight; }, n);
    for (const zoom of ['auto', '1.13', '1.37', '0.77', '2.09']) {
      await palette('zoom ' + zoom);
      if (zoom !== 'auto') await zoomIs(+zoom);
      for (let i = 1; i <= 7; i++) {
        await palette('pin ' + i);
        if (!await seen(i + 1)) hidden.push(`${i} at ${zoom}`);
      }
    }
    record('a pin shows its marker where the reader lands on it', !hidden.length, 'hidden: ' + hidden.join(', '));
  }
  if (run('paint')) {
    await load({ reset: true });
    // Every page on screen after a jump shows its raster. The defect this
    // guards: an image given its source while its page was still
    // content-visibility-skipped got no layout box once the page came back on
    // screen, so a loaded, decoded raster painted nothing (white page) until
    // something reattached it; it did not clear by waiting (seen past 800 ms
    // and after further frames). Bound: 2 s per step for the raster to be
    // decoded and laid out over its page. A fixture raster renders in tens of
    // ms; 2 s leaves room for a loaded machine, and the defect never clears in
    // that time. Six rounds because it hit about a third of rounds before.
    const onScreen = () => probe(() => {
      const pc = document.getElementById('page-container'), box = pc.getBoundingClientRect();
      return Array.from(pc.querySelectorAll('.pf')).map((pf) => {
        const r = pf.getBoundingClientRect();
        if (Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top) < 40) return null;
        const img = pf.querySelector('img.bi'), ir = img.getBoundingClientRect();
        return { page: parseInt(pf.id.slice(2), 16), state: pf.dataset.pdf2htmlRasterState, decoded: img.complete && img.naturalWidth > 1,
          covers: Math.abs(ir.width - r.width) < 2 && Math.abs(ir.height - r.height) < 2,
          x: r.left, y: Math.max(r.top, box.top), w: r.width, h: Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top) };
      }).filter(Boolean);
    });
    // Share of dark pixels inside each rect of a real screenshot, decoded in a helper page.
    const helper = await context.newPage();
    const ink = async (rects) => {
      const png = await page.screenshot();
      return helper.evaluate(async ({ b64, rects }) => {
        const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
        const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
        const g = c.getContext('2d'); g.drawImage(img, 0, 0);
        const sx = img.width / innerWidth;
        return rects.map((r) => {
          const d = g.getImageData(Math.round(r.x * sx), Math.round(r.y * sx), Math.max(1, Math.round(r.w * sx)), Math.max(1, Math.round(r.h * sx))).data;
          let dark = 0; for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 384) dark++;
          return dark / (d.length / 4);
        });
      }, { b64: png.toString('base64'), rects });
    };
    const far = Math.min(total - 2, Math.max(8, Math.floor(total / 2)));
    let worst = 0, failures = [], steps = 0;
    for (let round = 0; round < 6; round++) {
      await load({ reset: true });
      const seq = [
        ['pin p1', () => page.keyboard.press('Control+Shift+P')], ['page 8', () => palette('page 8')],
        ['back to pin', () => page.keyboard.press('Control+Shift+O')], ['undo', () => page.keyboard.press('Meta+z')],
        ['pins sidebar', () => palette('pins')], ['escape', () => page.keyboard.press('Escape')],
        ['far jump', () => palette(String(far))], ['back', async () => { await blurToDocument(); await page.keyboard.press('Meta+z'); }],
        ['forward', () => page.keyboard.press('Meta+Shift+z')], ['sidebar', () => page.keyboard.press('Meta+b')],
        ['back again', () => page.keyboard.press('Meta+z')], ['sidebar off', () => page.keyboard.press('Meta+b')],
      ];
      for (const [name, act] of seq) {
        await act();
        const t0 = Date.now();
        let pages;
        do {
          await page.waitForTimeout(50);
          pages = await onScreen();
        } while (pages.some((x) => x.state !== 'ready' || !x.decoded || !x.covers) && Date.now() - t0 < 2000);
        steps++;
        const bad = pages.filter((x) => x.state !== 'ready' || !x.decoded || !x.covers);
        const inks = bad.length ? [] : await ink(pages);
        const white = pages.filter((x, i) => inks[i] !== undefined && inks[i] < 0.002);
        if (bad.length || white.length) failures.push(`round ${round} ${name}: ` + JSON.stringify([...bad, ...white].map((x) => ({ p: x.page, state: x.state, decoded: x.decoded, covers: x.covers }))));
        else worst = Math.max(worst, Date.now() - t0);
      }
      await page.keyboard.press('Escape').catch(() => {});
    }
    await helper.close();
    record('[reader] after every jump, on-screen pages show a decoded raster covering the page within 2 s',
      failures.length === 0, failures.length ? failures.slice(0, 3).join(' | ') : `${steps} steps, slowest ${worst} ms`);
  }
  if (run('quality') && process.env.PDFV_SYNTHETIC === '1') {
    const cdp = await context.newCDPSession(page);
    const fullSize = () => {
      const img = document.querySelector('#pf1 img.bi');
      return img?.complete && img.currentSrc.endsWith('.png') &&
        img.naturalWidth >= Math.round(img.closest(".pf").getBoundingClientRect().width * devicePixelRatio);
    };
    async function checkPaintedPixels(label, selector) {
      // Playwright's screenshot helper resets the emulated pixel ratio.
      const { data: screenshot } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const result = await probe(async ({ screenshot, selector }) => {
        const shot = new Image();
        shot.src = 'data:image/png;base64,' + screenshot;
        await shot.decode();
        const actual = document.createElement('canvas');
        actual.width = shot.naturalWidth;
        actual.height = shot.naturalHeight;
        const painted = actual.getContext('2d');
        painted.drawImage(shot, 0, 0);
        const screen = painted.getImageData(0, 0, actual.width, actual.height).data;
        const expected = document.createElement('canvas');
        // Chromium's paint origin can round by a device pixel. Require one
        // shared integral offset across all tiles: no filtering or seam drift.
        const offsets = [-1, 0, 1].flatMap(y => [-1, 0, 1].map(x => (y * actual.width + x) * 4));
        const differences = new Array(offsets.length).fill(0);
        let checked = 0, ink = 0;
        for (const image of document.querySelectorAll(selector)) {
          const box = image.getBoundingClientRect();
          const x = Math.round(box.left * devicePixelRatio), y = Math.round(box.top * devicePixelRatio);
          const left = Math.max(96, x + 8), top = Math.max(96, y + 8);
          const right = Math.min(actual.width - 96, x + image.naturalWidth - 8);
          const bottom = Math.min(actual.height - 96, y + image.naturalHeight - 8);
          if (right <= left || bottom <= top) continue;
          const width = right - left, height = bottom - top;
          expected.width = width;
          expected.height = height;
          const reference = expected.getContext('2d');
          reference.drawImage(image, x - left, y - top);
          const pixels = reference.getImageData(0, 0, width, height).data;
          for (let row = 0; row < height; row++) {
            for (let col = 0; col < width; col++) {
              const src = (row * width + col) * 4;
              const dst = ((top + row) * actual.width + left + col) * 4;
              checked++;
              if (pixels[src] < 192 || pixels[src + 1] < 192 || pixels[src + 2] < 192) ink++;
              for (let i = 0; i < offsets.length; i++) {
                const target = dst + offsets[i];
                if (Math.abs(pixels[src] - screen[target]) > 1 ||
                    Math.abs(pixels[src + 1] - screen[target + 1]) > 1 ||
                    Math.abs(pixels[src + 2] - screen[target + 2]) > 1) differences[i]++;
              }
            }
          }
        }
        return { checked, ink, mismatched: Math.min(...differences) };
      }, { screenshot, selector });
      record(label, result.ink > 100 && result.mismatched === 0, JSON.stringify(result));
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...VIEWPORT, deviceScaleFactor: 2, mobile: false });
    try {
      await load({ reset: true });
      await page.waitForFunction(fullSize);
      record('[quality] first page paints in lossless PNG at Retina resolution', true);
      record('[quality] native find, selection and custom highlights tint only the raster', await probe(() => {
        const line = document.querySelector('#pf1 .t');
        const child = document.createElement('span');
        line.appendChild(child);
        try {
          return [line, child].every(node => [
            '::selection', '::search-text', '::highlight(pdf2html-search-hit)',
            '::highlight(pdf2html-search-active)', '::highlight(pdf2html-finger-url)',
            '::highlight(pdf2html-finger-doi)', '::highlight(pdf2html-finger-isbn)',
            '::highlight(pdf2html-finger-id)',
          ].every(selector => {
            const style = getComputedStyle(node, selector);
            return style.color === 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'rgba(0, 0, 0, 0)';
          }));
        } finally {
          child.remove();
        }
      }));
      await checkPaintedPixels('[quality] auto-fit paints the PDFium pixels one-to-one', '#pf1 img.bi');

      await palette('zoom 1.37');
      await page.waitForFunction(() => document.getElementById('page-container').style.getPropertyValue('--pdf2html-zoom') === '1.37');
      await page.waitForFunction(fullSize);
      await checkPaintedPixels('[quality] fractional zoom paints the PDFium pixels one-to-one', '#pf1 img.bi');

      const images = /\/p\/\d+\/\d+\.png$/;
      let unblock, requested = false;
      const gate = new Promise(resolve => { unblock = resolve; });
      const delay = async (route) => {
        if (route.request().url().includes('/p/1/')) requested = true;
        await gate;
        await route.continue().catch(() => {});
      };
      const previous = await page.locator('#pf1 img.bi').evaluate(img => img.currentSrc);
      await page.route(images, delay);
      try {
        await palette('zoom 2');
        record('[quality] slow zoom keeps the previous page visible at its exact size', requested && await page.evaluate(src => {
          const root = document.getElementById('page-container');
          const img = document.querySelector('#pf1 img.bi');
          return root.style.getPropertyValue('--pdf2html-zoom') === '1.37' &&
            img.currentSrc === src && img.complete && Math.abs(img.getBoundingClientRect().width * devicePixelRatio - img.naturalWidth) < 1;
        }, previous));
        await checkPaintedPixels('[quality] the waiting frame is still pixel-exact', '#pf1 img.bi');
      } finally {
        unblock();
        await page.unroute(images, delay);
      }
      await page.waitForFunction(() => document.getElementById('page-container').style.getPropertyValue('--pdf2html-zoom') === '2');
      await page.waitForFunction(fullSize);
      record('[quality] zoom requests and shows a new device-resolution PNG',
        previous !== await page.locator('#pf1 img.bi').evaluate(img => img.currentSrc));
      await checkPaintedPixels('[quality] the replacement frame is pixel-exact', '#pf1 img.bi');

      await palette('zoom 8.13');
      const tilesCoverViewport = () => {
        const pf = document.getElementById('pf1');
        const root = document.getElementById('page-container');
        const tiles = [...pf.querySelectorAll('.pdf2html-raster-tile')];
        if (pf.dataset.pdf2htmlRasterState !== 'ready' || !tiles.length) return false;
        const frame = pf.getBoundingClientRect();
        const box = root.getBoundingClientRect();
        const left = Math.max(box.left, frame.left), right = Math.min(box.left + root.clientWidth, frame.right);
        const top = Math.max(box.top, frame.top), bottom = Math.min(box.top + root.clientHeight, frame.bottom);
        if (right <= left || bottom <= top) return false;
        const rects = [];
        for (const img of tiles) {
          const rect = img.getBoundingClientRect();
          if (!img.complete || !img.currentSrc.includes('/tile/') ||
              Math.abs(img.naturalWidth - rect.width * devicePixelRatio) > 1 ||
              Math.abs(img.naturalHeight - rect.height * devicePixelRatio) > 1) return false;
          rects.push(rect);
        }
        for (let y = top + 1; y < bottom; y += 32) {
          for (let x = left + 1; x < right; x += 32) {
            if (!rects.some(r => x >= r.left - 0.05 && x <= r.right + 0.05 && y >= r.top - 0.05 && y <= r.bottom + 0.05)) return false;
          }
        }
        return true;
      };
      await page.waitForFunction(tilesCoverViewport);
      record('[quality] zoom above the full-image limit paints lossless device-resolution tiles', true);
      await checkPaintedPixels('[quality] tiles paint the PDFium pixels one-to-one', '#pf1 .pdf2html-raster-tile');
      const tileSources = () => page.locator('#pf1 .pdf2html-raster-tile').evaluateAll(images => images.map(img => img.currentSrc));
      const before = await tileSources();
      await probe(() => document.getElementById('page-container').scrollBy(1100, 1100));
      await page.waitForFunction(tilesCoverViewport);
      const after = await tileSources();
      record('[quality] panning covers the new viewport and releases old tiles',
        after.some(src => !before.includes(src)) && before.some(src => !after.includes(src)));
      await cdp.send('Emulation.setDeviceMetricsOverride',
        { ...VIEWPORT, width: VIEWPORT.width - 32, deviceScaleFactor: 1.5, mobile: false });
      await page.waitForFunction(() => devicePixelRatio === 1.5);
      await page.waitForFunction(tilesCoverViewport);
      record('[quality] a change of display pixel ratio refreshes the tiles', true);
      await probe(() => document.getElementById('page-container').scrollTo(0, 0));
      await page.waitForFunction(tilesCoverViewport);
      await checkPaintedPixels('[quality] tiles at a fractional display ratio retain their pixels', '#pf1 .pdf2html-raster-tile');

      // Moving a window to a narrower screen while Cmd+0 is decoding
      // must commit auto-fit, including the preference used on reopen.
      let resumeFit;
      const waitingFit = new Promise(resolve => { resumeFit = resolve; });
      const holdFit = async route => {
        await waitingFit;
        await route.continue().catch(() => {});
      };
      await page.route(images, holdFit);
      try {
        await Promise.all([
          page.waitForRequest(/\/p\/1\/\d+\.png$/),
          page.keyboard.press('Meta+0'),
        ]);
        await cdp.send('Emulation.setDeviceMetricsOverride',
          { ...VIEWPORT, width: 736, deviceScaleFactor: 1, mobile: false });
        await page.waitForFunction(() => innerWidth === 736 && devicePixelRatio === 1);
        await probe(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
      } finally {
        resumeFit();
        await page.unroute(images, holdFit);
      }
      await page.waitForFunction(fullSize);
      record('[quality] a resize during Cmd+0 keeps auto-fit for the next visit', await probe(() => {
        const page = document.getElementById('pf1').getBoundingClientRect();
        const root = document.getElementById('page-container');
        return Math.abs(page.width - root.clientWidth * 0.85) <= 1 &&
          Object.keys(localStorage).some(k => k.startsWith('pdf2html-zoom:') && localStorage[k] === 'auto');
      }));
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      await cdp.detach();
    }
  }
  if (run('hierarchy')) {
    // Generated shell only: replace its outline before the model reads it.
    // The shell moves to its titled address (/r/<hash>/<slug>), which a
    // reload then asks for, so both addresses are intercepted.
    const shellPath = new globalThis.URL(URL).pathname.match(/^\/r\/[a-f0-9]+\//)?.[0];
    const shellUrl = (url) => url.href === URL || (Boolean(shellPath) && url.pathname.startsWith(shellPath)
      && /^(?!ocr$|icon$)[a-z0-9-]*$/.test(url.pathname.slice(shellPath.length)));
    const outlined = (list) => page.route(shellUrl, async route => {
      const r = await route.fetch(); let html = await r.text();
      html = html.replace(/<div id="outline">[\s\S]*?<\/div>/, '<div id="outline"><ul>'+list+'</ul></div>');
      await route.fulfill({response:r,body:html});
    });
    const children = Array.from({length:1998}, (_,i)=>'<li><a href="#pf8">Detail '+i+'</a></li>').join('');
    await outlined('<li><a href="#pf1">Chapter</a><ul><li><a href="#pf4">Section</a><ul>'+children+'</ul></li></ul></li>');
    async function keyboardCost() {
      return probe(() => {
        const times=[];
        for(let i=0;i<10;i++) {
          const t=performance.now();
          document.getElementById('pdf2html-sidebar-body').dispatchEvent(new KeyboardEvent('keydown',{key:'j',ctrlKey:true,bubbles:true}));
          void document.getElementById('outline').offsetHeight;
          times.push(performance.now()-t);
        }
        return times.sort((a,b)=>a-b)[5];
      });
    }
    if (process.env.PDFV_BASELINE_SIDEBAR) {
      await page.route('**/overlay-sidebar.js*', route=>route.fulfill({contentType:'text/javascript',body:require('fs').readFileSync(process.env.PDFV_BASELINE_SIDEBAR,'utf8')}));
      await load({reset:true}); await page.keyboard.press('Meta+b'); await page.waitForTimeout(300);
      record('2000-entry baseline keyboard median',true,(await keyboardCost()).toFixed(2)+' ms');
      await page.unroute('**/overlay-sidebar.js*');
    }
    const start = Date.now(); await load({reset:true});
    await page.keyboard.press('Meta+b'); await page.waitForTimeout(300);
    record('2000-entry tree starts below level two collapsed', await page.locator('#outline a').count()===2000 && await page.locator('#outline ul[hidden]').count()===1, 'load through mounted sidebar '+(Date.now()-start)+' ms (includes network/raster)');
    if (process.env.PDFV_SCREENSHOTS) await page.screenshot({path:process.env.PDFV_SCREENSHOTS+'/outline-collapsed.png'});
    await page.keyboard.press('h');
    record('h collapses selected outline branch', await page.locator('#outline > ul > li > ul[hidden]').count()===1);
    await page.keyboard.press('l');
    record('l expands selected outline branch', await page.locator('#outline > ul > li > ul[hidden]').count()===0);
    record('2000-entry tree keyboard median',true,(await keyboardCost()).toFixed(2)+' ms');
    const timing = await probe(() => { const b=document.querySelectorAll('.pdf2html-disclosure')[1], t=performance.now(); b.click(); return performance.now()-t; });
    record('2000-entry disclosure stays below 100 ms', timing<100, timing.toFixed(2)+' ms');
    if (process.env.PDFV_SCREENSHOTS) await page.screenshot({path:process.env.PDFV_SCREENSHOTS+'/outline-expanded.png'});
    await page.locator('.pdf2html-disclosure').nth(1).click();
    await page.waitForTimeout(1100); await page.reload(); await page.waitForSelector('.pdf2html-disclosure', {state:'attached'}); await page.evaluate(installProbe);
    record('collapsed state persists', await page.locator('#outline ul[hidden]').count()===1);
    await palette('page 8');
    record('current branch opens automatically', await page.locator('#outline ul[hidden]').count()===0);
    await palette('counter');
    record('counter prefers top-level chapter with deep hover', await page.locator('#pdf2html-pageno').innerText().then(t=>t.includes('Chapter')&&!t.includes('Detail')) && await page.locator('#pdf2html-pageno').getAttribute('title').then(t=>t.includes('Detail')));
    await page.unroute(shellUrl);

    // A long outline, three pages to a chapter: "Chapter 3" on page 7,
    // "Section 3" on page 8, "Detail 3" on page 9 in a branch that starts closed.
    if (process.env.PDFV_SYNTHETIC === '1') {
      const row = (page, label, under = '') => `<li><a href="#pf${page.toString(16)}">${label}</a>${under && `<ul>${under}</ul>`}</li>`;
      await outlined(Array.from({ length: 50 }, (_, i) => row(3 * i + 1, 'Chapter ' + (i + 1), row(3 * i + 2, 'Section ' + (i + 1), row(3 * i + 3, 'Detail ' + (i + 1))))).join(''));
      const open = async (n) => {
        await load({ reset: true });
        await palette(String(n));
        await blurToDocument();
        await page.keyboard.press('Meta+b');
        await settle();
      };
      const rows = () => probe(async () => {
        await window.__probe.frames();
        const named = (kind) => Array.from(document.querySelectorAll('#outline a.pdf2html-' + kind), (a) => a.textContent).join();
        return { active: named('active'), selected: named('selected') };
      });

      const is = (name, got, active, selected) => record(name, got.active === active && got.selected === selected, JSON.stringify(got));

      await open(100);
      is('opening the sidebar on a row far down selects no other row', await rows(), 'Chapter 34', '');
      for (let i = 0; i < 3; i++) { await page.keyboard.press('Control+ArrowRight'); await settle(); }
      is('coming back to the Outline tab selects no other row', await rows(), 'Chapter 34', '');
      await palette('40');
      await page.keyboard.press('ArrowDown');
      is('after a jump the arrow keys start at the new section', await rows(), 'Chapter 14', 'Section 14');

      await open(1);
      for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
      const moved = await rows();
      const atTop = await probe(() => { const body = document.getElementById('pdf2html-sidebar-body'), top = body.scrollTop; body.scrollTop = 900; return top === 0; });
      const scrolled = await rows();
      record('the selection follows a scroll of the sidebar after moves at its top', atTop && moved.selected === 'Section 2'
        && scrolled.selected !== moved.selected && scrolled.selected !== '', JSON.stringify([atTop, moved, scrolled]));

      await open(40);
      await page.keyboard.press('Control+j');
      const chosen = await rows();
      await page.locator('#outline a', { hasText: /^Chapter 14$/ }).click();
      await settle();
      const cleared = await rows();
      record('a click on the current row takes the selection off another', chosen.selected === 'Section 14' && cleared.selected === '', JSON.stringify([chosen, cleared]));

      await open(9);
      await page.locator('#outline > ul > li:nth-child(3) > .pdf2html-disclosure').click();
      const folded = await rows();
      await page.keyboard.press('ArrowDown');
      const below = await rows();
      record('after a chapter is folded around the current row the arrow keys go on from the chapter', folded.active === 'Detail 3' && below.selected === 'Chapter 4', JSON.stringify([folded, below]));

      await open(9);
      await palette('12');
      const stored = () => probe(() => JSON.parse(Object.entries(localStorage).find(([key]) => key.startsWith('pdf2html-outline:'))?.[1] || '{}').value);
      const closedNow = () => probe(() => Array.from(document.querySelectorAll('#outline ul[hidden]'), (ul) => ul.textContent.replace('Detail ', '')).filter((n) => n < 6).join());
      const fold = (n) => page.locator('#outline > ul > li:nth-child(5) > ul > li > .pdf2html-disclosure, #outline > ul > li:nth-child(4) > ul > li > .pdf2html-disclosure').nth(n);
      const read = await closedNow();
      await fold(1).click();                     // Section 5: the reader's own choice
      const kept = Object.values(await stored());
      record('only what the reader opened is remembered', read === '1,2,5' && kept.join() === 'false', JSON.stringify([read, await stored()]));
      await fold(0).click();                     // Section 4, opened by reading: closed by hand
      const byHand = await closedNow();
      await palette('100');
      await palette('12');
      const again = await closedNow();
      await palette('100');
      await settle();
      await load();
      record('a branch the reader closed opens for reading and is closed the next time', byHand === '1,2,4' && again === '1,2' && await closedNow() === '1,2,3,4',
        JSON.stringify([byHand, again, await closedNow()]));

      // Enter belongs to a button or link with the focus, and else to the selection.
      await open(40);
      const pressed = async (selector, before = async () => {}) => {
        await palette('40');
        await probe(() => { if (!document.body.classList.contains('sidebar-shown')) document.getElementById('pdf2html-toggle').click(); });
        await settle();
        await page.locator(selector).focus();
        await before();
        await page.keyboard.press('Enter');
        await settle();
        return probe(() => ({ page: window.__probe.mostVisible(), tab: document.body.dataset.sidebarTab,
          shown: document.body.classList.contains('sidebar-shown') }));
      };
      const enters = {
        close: await pressed('.pdf2html-sidebar-close'),
        link: await pressed('#outline > ul > li:nth-child(16) > a'),
        moved: await pressed('#outline > ul > li:nth-child(16) > a', () => page.keyboard.press('Control+j')),
        tab: await pressed('[data-tab=thumbs]'),
      };
      record('Enter on a button or row with the focus works that one', JSON.stringify(enters) === JSON.stringify({
        close: { page: 40, tab: 'outline', shown: false }, link: { page: 46, tab: 'outline', shown: true },
        moved: { page: 41, tab: 'outline', shown: true }, tab: { page: 40, tab: 'thumbs', shown: true } }), JSON.stringify(enters));
      await page.locator('[data-tab=outline]').click();
      await palette('40');
      // One in view: a scroll of the sidebar would move the selection.
      await page.locator('#outline > ul > li:nth-child(15) > .pdf2html-disclosure').click();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await settle();
      record('after a click on a branch the arrow keys and Enter work the list', await probe(() => window.__probe.mostVisible()) === 41);
      await page.unroute(shellUrl);
    }
  }

  group = null;
  // Some groups need the generated fixture: they must not pass by judging nothing.
  const silent = only ? [...only].filter((name) => !judged.has(name)) : [];
  record('every group asked for judged something', silent.length === 0, silent.join(', '));
  record('no failed asset requests', failedAssets.length===0, failedAssets.join(' | '));
  record('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close();
}

// A wedged page must fail the run, not hang it.
const HARNESS_TIMEOUT_MS = patient(5 * 60 * 1000);
setTimeout(() => {
  record('harness finished in time', false, `no result after ${HARNESS_TIMEOUT_MS / 1000}s`);
  console.log('verify-overlay: FAIL — timed out');
  process.exit(1);
}, HARNESS_TIMEOUT_MS).unref();

main()
  .catch((err) => record('harness ran to completion', false, err.stack || String(err)))
  .finally(async () => {
    if (activeBrowser) await activeBrowser.close();
    const failed = results.filter((r) => !r.ok).length;
    console.log(`verify-overlay: ${failed ? 'FAIL' : 'PASS'} — ${results.length - failed}/${results.length} checks`);
    process.exitCode = failed ? 1 : 0;
  });
