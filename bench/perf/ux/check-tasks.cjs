#!/usr/bin/env node
// Fault injection and boundary checks run separately from scored timings.
// Same scratch installation, generated documents and real keyboard as tasks.cjs.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const { session, pause } = require('./session.cjs');

let stage = 'setup';
async function check({ page, context, scratch, docs, log, daemon, signedOrigin, publicOrigin }) {
  const errors = [];
  page.on('pageerror', e => errors.push(e.stack || String(e)));
  const key = k => page.keyboard.press(k);
  const keys = async (...ks) => { for (const k of ks) await key(k); };
  const file = (name, tag) => {
    const pdf = docs.find(d => d.name === name).pdf;
    const target = path.join(scratch, tag + '-' + name + '.pdf');
    fs.writeFileSync(target, Buffer.concat([pdf, Buffer.from('\n% ' + tag + '\n')]));
    return pathToFileURL(target).href;
  };
  function pass(detail = {}) {
    assert.deepEqual(errors, []);
    log({ passed:stage, ...detail });
    console.log('PASS',stage, JSON.stringify(detail));
  }
  const wait = (f, arg) => page.waitForFunction(f, arg);
  async function go(url) {
    try { await page.goto(url,{waitUntil:'commit'}); }
    catch (e) { if (!/ERR_ABORTED|interrupted/.test(e.message)) throw e; }
  }
  async function opened(url, reload = false) {
    if (reload) await page.reload({ waitUntil:'commit' }).catch(e => {
      if (!/ERR_ABORTED|interrupted/.test(e.message)) throw e;
    });
    else {
      await go('about:blank');
      await go(url);
    }
    await wait(() => document.querySelector('#pdf2html-pageno-current') &&
      [...document.querySelectorAll('.pf[data-pdf2html-raster-state="ready"]')].some(p => {
        const b = p.getBoundingClientRect(), img = p.querySelector('img.bi');
        return b.top<innerHeight && b.bottom>0 && img?.complete &&
          img.naturalWidth >= Math.round(b.width*devicePixelRatio)-1;
      }));
  }
  async function palette(value) {
    await key(':');
    await page.keyboard.type(String(value));
    await key('Enter');
    await wait(() => !document.getElementById('pdf2html-palette'));
  }
  const position = n => page.evaluate(n => {
    const root = document.getElementById('page-container');
    const pf = document.getElementById('pf'+n.toString(16));
    const rect = pf.getBoundingClientRect();
    return { n,x:rect.x,y:rect.y,w:rect.width,h:rect.height,top:root.scrollTop,left:root.scrollLeft,
      hash:document.querySelector('meta[name="pdf2html-hash"]').content };
  },n);
  async function landed({n,x,y}) {
    await wait(({n,x,y}) => {
      const pf = document.getElementById('pf'+n.toString(16));
      const img = pf?.querySelector('img.bi'), r = pf?.getBoundingClientRect();
      return !!r && (x == null || Math.abs(r.x-x)<=1.1) && Math.abs(r.y-y)<=1.1 &&
        pf.dataset.pdf2htmlRasterState==='ready' && img.complete &&
        img.naturalWidth>=Math.round(r.width*devicePixelRatio)-1;
    }, {n,x,y});
    return position(n);
  }
  const state = async hash => (await (await fetch('http://127.0.0.1:'+daemon.port+'/entry/'+hash+'/state')).json());
  const word = n => 'transect'+String(n).padStart(4,'0')+'north';
  async function find(q) {
    await key('Meta+k');
    await page.keyboard.insertText(q);
    await key('Enter');
  }
  async function highlighted(n, text) {
    await wait(({n,text}) => {
      const marks = CSS.highlights.get('pdf2html-search-hit');
      return marks && [...marks].some(r => {
        const rect = r.getBoundingClientRect();
        return r.startContainer.parentElement.closest('.pf').id==='pf'+n.toString(16) &&
          r.toString()===text && rect.top>=0 && rect.bottom<=innerHeight;
      });
    }, {n,text});
  }
  const loaded = () => wait(() => document.documentElement.dataset.readerText==='complete');
  async function searchRace(scenario) {
    stage = 'search '+scenario;
    const url = file('book',scenario);
    const pattern = '**/r/*/text/*.json';
    const target = 100, second = 131;
    const query = scenario === 'absent' ? 'utterly-absent-term' : word(target);
    let firstDone, restDone, attempts = 0, later = 0;
    const earlier = new Promise(resolve => { firstDone=resolve; });
    const laterPages = new Promise(resolve => { restDone=resolve; });
    await context.route(pattern, async route => {
      const i = Number(route.request().url().split('/').pop().split('.')[0]);
      if (i===3) {
        attempts++;
        await earlier;
        if (scenario==='failure') return route.fulfill({ status:200, json:{first:97,pages:['']} });
      } else if (i===4 && scenario==='ordered') {
        // Install an identical occurrence in a later range and deliver that
        // range *first*. A race to any text would jump to the wrong page.
        const response = await route.fetch();
        const data = await response.json();
        const idx = second-data.first;
        assert(data.pages[idx].includes(word(second)));
        data.pages[idx] = data.pages[idx].replace(word(second),query);
        return route.fulfill({ response, json:data });
      } else if (i>=5) {
        later++;
        await laterPages;
      }
      return route.continue();
    });
    try {
      await opened(url);
      const origin = await position(1);
      await find(query);
      const field = page.locator('#pdf2html-search-input');
      await wait(() => document.getElementById('pdf2html-search-count')?.textContent==='Searching…');
      assert.equal(await field.inputValue(),query);
      assert.equal(await page.evaluate(()=>document.documentElement.dataset.readerText),'loading');
      if (scenario==='cancel') await key('Escape');
      if (scenario==='edit') { await field.fill('different'); await field.fill(query); }
      if (scenario==='blur') await field.blur();
      if (scenario==='replace') {
        await key('Escape');
        await find(word(145));
      }
      if (scenario==='ordered') {
        await wait(n=>!document.getElementById('pf'+n.toString(16)).hasAttribute('data-reader-pending'),second);
        await wait(()=>document.getElementById('pdf2html-search-progress')?.textContent==='96 of 768 pages');
        assert.equal((await position(1)).top, origin.top);
      }
      firstDone();
      if (scenario==='ordered' || scenario==='replace') {
        const chosen = scenario==='ordered' ? target : 145;
        await highlighted(chosen,word(chosen));
        assert.equal(await page.evaluate(()=>document.documentElement.dataset.readerText),'loading');
        await keys('Escape','Meta+z');
        await landed(origin);
      }
      restDone();
      await loaded();
      await pause(100);
      assert(attempts && later);
      assert.equal((await position(1)).top,origin.top);
      assert.equal(await page.evaluate(()=>CSS.highlights.has('pdf2html-search-hit')),false);
      if (scenario==='edit') assert.equal(await field.inputValue(),query);
      else assert.equal(await field.count(),0);
      const toast = await page.evaluate(()=>document.getElementById('pdf2html-toast')?.textContent);
      if (scenario==='absent') assert(toast?.includes(query));
      if (scenario==='failure') {
        assert.equal(attempts,3);
        assert(toast?.includes('Some pages could not be searched'));
      }
      pass({ attempts,later });
    } finally {
      firstDone(); restDone();
      await context.unroute(pattern);
    }
  }
  await opened(signedOrigin.url+'/900000/report.pdf');
  await loaded();
  for (const scenario of ['ordered','cancel','edit','blur','replace','absent','failure']) await searchRace(scenario);


  stage = 'reverse at top';
  const local = file('report','navigation');
  await opened(local);
  await loaded();
  const first = await position(1);
  await keys('j','j','j','k');
  await pause(120);
  const reverse = await position(1);
  assert.equal(reverse.top-first.top,120);
  pass({ delta:reverse.top-first.top });
  stage = 'page one and close before debounce';
  await opened(local);
  await landed(reverse);
  await key('j');
  const tapped = await position(1);
  assert.equal(tapped.top,reverse.top+60);
  await go('about:blank');
  for (let i=0;i<60;i++) {
    const stored = (await state(tapped.hash)).position;
    if (Math.abs(stored?.value?.anchor?.y*tapped.h+tapped.y)<1) break;
    await pause(20);
  }
  const saved = (await state(tapped.hash)).position.value;
  assert.equal(saved.page,1);
  assert(Math.abs(saved.anchor.y*tapped.h+tapped.y)<1);
  await opened(local);
  await landed(tapped);
  pass({ page:saved.page,y:tapped.y });
  stage = 'held key, repeat and release';
  await page.keyboard.down('j');
  await pause(170);
  const held = await position(1);
  await page.keyboard.down('j');
  await pause(170);
  await page.keyboard.up('j');
  const released = await position(1);
  assert(held.top>tapped.top && released.top>held.top);
  await pause(120);
  assert.equal((await position(1)).top,released.top);
  pass({ held:held.top-tapped.top,final:released.top-tapped.top });

  stage = 'successive page keys without a pause';
  await palette(10);
  await landed({n:10,y:8});
  await keys('e','e','q','e');
  await landed({n:12,y:8});
  pass();
  stage = 'manual zoom, both axes and reload';
  await palette('zoom 2.5');
  await wait(()=>document.getElementById('page-container').scrollWidth>innerWidth+95);
  await palette(17);
  await landed({n:17,y:8});
  await page.mouse.move(610,330);
  await page.mouse.wheel(98,283);
  await wait(()=>document.getElementById('page-container').scrollLeft>80);
  await pause(710); // let the public fragment follow the page
  const zoomed = await position(17);
  assert(zoomed.left>80 && zoomed.y<-240);
  assert.equal(new URL(page.url()).hash,'#page=17');
  await opened(local,true);
  const same = await landed(zoomed);
  assert.equal(same.w,zoomed.w);
  pass({ x:same.x,y:same.y,width:same.w });
  stage = 'same document, explicit page beats saved line';
  await opened(local+'#page=17');
  await landed({n:17,y:8});
  await opened(local+'#pf9');
  await landed({n:9,y:8});
  pass();
  stage = 'fraction after window resize';
  await palette('zoom auto');
  await palette(14);
  await landed({n:14,y:8});
  await keys('j','j','j','j');
  const sized = await position(14);
  await pause(200);
  await go('about:blank');
  await page.setViewportSize({width:780,height:656});
  await opened(local);
  const smaller = await position(14);
  assert(smaller.h<sized.h);
  assert(Math.abs(smaller.y - sized.y*smaller.h/sized.h)<1.1);
  pass({ before:sized.y/sized.h,after:smaller.y/smaller.h });
  await page.setViewportSize({width:1352,height:878});
  await pause(220);
  stage = 'partial preceding page and reload';
  await palette(8);
  await landed({n:8,y:8});
  await keys('k','k');
  const between = await position(8);
  await pause(175);
  const split = (await state(between.hash)).position.value;
  assert.equal(split.page,8);
  assert.equal(split.anchor.page,7);
  await opened(local);
  await landed(between);
  pass({ page:split.page,anchor:split.anchor.page });
  stage = 'preview does not replace the reading position';
  await key('Meta+k');
  await page.keyboard.insertText('20');
  await wait(()=>document.getElementById('pf14').getBoundingClientRect().top<innerHeight);
  await pause(250);
  await opened(local);
  await landed(between);
  pass();
  stage = 'two switches inside one second';
  const a = file('book','frequent'), b = file('slides','recent'), c = file('journal','current');
  await opened(a); await loaded();
  const firstHash = (await position(1)).hash;
  await opened(b); await loaded();
  const secondHash = (await position(1)).hash;
  await opened(c); await loaded();
  await go('about:blank');
  await pause(1001-Date.now()%1000);
  await opened(a);
  await key('j');
  await opened(b);
  await keys('j','j');
  const latest = await position(1);
  await opened(c);
  await keys('Meta+p','Enter');
  await page.waitForURL(u=>u.href.split('#')[0]===b,{waitUntil:'commit'});
  await landed(latest);
  const at = (await state(firstHash)).position.ts;
  const bt = (await state(secondHash)).position.ts;
  assert.equal(Math.floor(at/1000),Math.floor(bt/1000),'fixture missed same-second race');
  assert(bt>at);
  pass({ gap:bt-at });


  stage = 'late state cannot move a reader who scrolled within page one';
  const routePattern = '**/entry/'+tapped.hash+'/state';
  let release, received = false;
  const hold = new Promise(resolve=>{release=resolve;});
  await context.route(routePattern,async route=>{
    received = true;
    const ts = Date.now();
    await hold;
    await route.fulfill({ status:200, json:{ position:{value:{ page:10,anchor:{page:10,x:0,y:.32} },ts} } });
  });
  try {
    // A direct daemon tab uses the asynchronous read and its own empty
    // site storage. The in-place reader has the same state in its shell.
    await opened('http://localhost:'+daemon.port+'/r/'+tapped.hash+'/report?_pdfvw=local');
    for (let i=0;i<80&&!received;i++) await pause(15);
    assert(received);
    assert.equal((await position(1)).top,0);
    await key('j');
    const moved = await position(1);
    assert.equal(moved.top,60);
    release();
    await pause(300);
    const final = await landed(moved);
    assert.equal(final.top,moved.top);
    pass({ top:final.top });
  } finally {
    release();
    await context.unroute(routePattern);
  }
  stage = 'interrupted finder and command input';
  await keys('Meta+k','Escape',':','Escape','/','Escape','j');
  await pause(120);
  assert.equal((await position(1)).top,120);
  assert.equal(await page.locator('#pdf2html-finder,#pdf2html-search,#pdf2html-palette').count(),0);
  pass();

  stage = 'distant match with wraparound, undo and redo';
  await palette(17);
  const origin = await landed({n:17,y:8});
  await keys('j','j');
  const start = await position(17);
  await find(word(4));
  await highlighted(4,word(4));
  const match = await position(4);
  await keys('Escape','Meta+z');
  await landed(start);
  await key('Meta+Shift+z');
  await landed(match);
  pass({ page:start.n,delta:start.top-origin.top,destination:match.n });

  stage = 'within-page result at high magnification';
  await palette('zoom 2');
  await palette(8);
  await landed({n:8,y:8});
  await keys('d','d');
  const low = await position(8);
  await find(word(8));
  await highlighted(8,word(8));
  await keys('Escape','Meta+z');
  await landed(low);
  pass({ delta:Math.round(low.y) });

  stage = 'select the first visible line immediately after a distant search';
  const attempts = 32;
  for (let i = 0; i < attempts; i++) {
    await opened(file('slides','select-'+i));
    const n = [16,19,21,24][i%4];
    await find(word(n));
    const hit = await wait(n => {
      const frame = document.getElementById('pf'+n.toString(16));
      const line = frame.querySelectorAll('.t')[1];
      if (!line || frame.dataset.pdf2htmlRasterState!=='ready') return;
      const r = line.getBoundingClientRect();
      if (r.top < 0 || r.bottom > innerHeight || !r.width) return;
      return { x:r.left+Math.min(18,r.width/3), y:(r.top+r.bottom)/2, text:line.textContent.trim() };
    },n);
    const target = await hit.jsonValue();
    assert(target.text.includes(word(n)));
    await key('Escape');
    await page.mouse.click(target.x,target.y,{clickCount:3});
    const selected = await page.evaluate(() => getSelection().toString().trim());
    assert.equal(selected,target.text,'a triple click should select exactly the line under the cursor');
  }
  pass({ attempts });

}

session({ observe: () => {}, execute: check, current: () => stage })
  .catch(error => { console.error(error); process.exitCode = 1; });
