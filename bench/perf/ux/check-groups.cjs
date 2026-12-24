#!/usr/bin/env node
// Mixed sheet sizes, offscreen native search and selection across page groups.
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {session, pause} = require('./session.cjs');
let stage='open';
async function check({ page, log }) {
  const errors=[];
  page.on('pageerror',e=>errors.push(String(e)));
  const key=k=>page.keyboard.press(k);
  async function palette(command) {
    await key(':');
    await page.keyboard.type(String(command));
    await key('Enter');
    await page.waitForFunction(()=>!document.getElementById('pdf2html-palette'));
  }
  async function landed(n,lead=8) {
    await page.waitForFunction(({n,lead})=>{
      const frame=document.getElementById('pf'+n.toString(16));
      return frame?.dataset.pdf2htmlRasterState==='ready' &&
        Math.abs(frame.getBoundingClientRect().top-lead)<1.1;
    },{n,lead},{timeout:4000}).catch(async error=>{
      const detail=await page.evaluate(n=>{
        const p=document.getElementById('pf'+n.toString(16));
        return { n, top:p?.getBoundingClientRect().top, state:p?.dataset.pdf2htmlRasterState,
          zoom:getComputedStyle(p).zoom, start:p?.parentElement.getBoundingClientRect().top };
      },n);
      console.error('Expected top',lead,'observed',JSON.stringify(detail));
      throw error;
    });
  }
  async function current(n) {
    await page.waitForFunction(n=>+document.getElementById('pdf2html-pageno-current').textContent===n,n,{timeout:1200});
  }
  async function zoom(z) {
    await palette('zoom '+z);
    await page.waitForFunction(z=>{
      const root=document.getElementById('page-container');
      return +root.style.getPropertyValue('--pdf2html-zoom')===z &&
        !root.classList.contains('pdf2html-zoom-moving');
    },z);
  }
  function pass(result={}) {
    assert.deepEqual(errors,[]);
    log({passed:stage,...result});
    console.log('PASS',stage,JSON.stringify(result));
  }
  const file=path.resolve(process.argv[4],'checks/mixed.pdf');
  await page.goto(pathToFileURL(file).href,{waitUntil:'commit'}).catch(e=>{
    if (!/interrupted|ERR_ABORTED/.test(e.message)) throw e;
  });
  await page.waitForFunction(()=>document.documentElement.dataset.readerText==='complete');
  assert.equal(await page.locator('#page-container .pf').count(),147);
  assert(await page.locator('.pdf2html-pages').count()>8);
  // window.find selects the hit. Unlike the browser's Find bar it
  // doesn't scroll the nested container, so exercise the viewer jump too.
  stage='native selection and viewer search at the far end of a book';
  assert(await page.evaluate(()=>window.find('transect0144north',true,false,false)));
  assert.equal(await page.evaluate(()=>getSelection().toString()),'transect0144north');
  assert.equal(await page.evaluate(()=>getSelection().anchorNode.parentElement.closest('.pf').id),'pf90');
  await key('Escape');
  await key('Meta+k');
  await page.keyboard.insertText('transect0144north');
  await key('Enter');
  await current(144);
  await page.waitForFunction(()=>document.getElementById('pf90').dataset.pdf2htmlRasterState==='ready');
  const hit=await page.locator('#pf90 .t').first().boundingBox();
  assert(hit.y>=0 && hit.y+hit.height<878);
  await key('Escape');
  pass();
  for (const z of [1,1.333,1.75,.93,2.03]) {
    stage='all page edges at '+z;
    await zoom(z);
    const result=await page.evaluate(z=>{
      const root=document.getElementById('page-container');
      let width=0,height=0,x=0,gap=0,last=0;
      for(const pf of root.querySelectorAll('.pf')){
        const r=pf.getBoundingClientRect();
        const w=parseFloat(pf.style.width)*z, h=parseFloat(pf.style.height)*z;
        width=Math.max(width,Math.abs(r.width-w));
        height=Math.max(height,Math.abs(r.height-h));
        x=Math.max(x,Math.abs(r.left+root.scrollLeft-Math.max(0,(root.clientWidth-w)/2)));
        if(last) gap=Math.max(gap,Math.abs(r.top-last-13*z));
        last=r.bottom;
      }
      return {width,height,x,gap,horizontal:root.scrollWidth};
    },z);
    for(const k of ['width','height','x','gap']) assert(result[k]<.6,k+' '+JSON.stringify(result));
    assert(Math.abs(result.horizontal-Math.max(1352,970.5*z))<1.5);
    pass(result);
  }
  stage='wide page at a size change';
  await palette('17');
  await landed(17);
  await current(17);
  await page.evaluate(()=>{ const root=document.getElementById('page-container'); root.scrollLeft=5000; });
  await pause(80);
  assert(Math.abs(await page.locator('#pf11').evaluate(p=>p.getBoundingClientRect().right-innerWidth))<1);
  pass();
  stage='page changes and text selection across group boundaries';
  await zoom(1.333);
  for(const n of [129,16,17,18,19,61,60,91,92,43,42,130]) {
    await palette(n);
    await landed(n);
    await current(n);
    const box=await page.evaluate(n=>{
      const frame=document.getElementById('pf'+n.toString(16)), t=frame.querySelector('.t');
      const r=t.getBoundingClientRect();
      return {x:r.left+10,y:r.top+r.height/2};
    },n);
    await page.mouse.click(box.x,box.y,{clickCount:3});
    const text=await page.evaluate(()=>getSelection().toString().trim());
    assert.equal(text,'Station transect'+String(n).padStart(4,'0')+'north');
    await key('Escape');
  }
  const span=await page.evaluate(()=>{
    const start=document.querySelectorAll('#pf10 .t')[2].firstChild;
    const end=document.querySelector('#pf11 .t').firstChild;
    getSelection().setBaseAndExtent(start,0,end,end.length);
    return getSelection().toString().trim().replace(/\s+/g,' ');
  });
  assert.equal(span,'End of sheet 16 Station transect0017north');
  pass();
  stage='reopen on a middle sheet without flashing the counter';
  await key('Escape');
  await palette(70); await landed(70);
  await key('j'); await pause(250);
  const y=await page.locator('#pf46').evaluate(el=>el.getBoundingClientRect().top);
  assert(Math.abs(y+52)<1.1);
  await page.reload({waitUntil:'commit'}).catch(e=>{
    if (!/interrupted|ERR_ABORTED/.test(e.message))throw e;
  });
  await landed(70,y);
  await current(70);
  assert.equal(await page.evaluate(()=>getComputedStyle(document.getElementById('pdf2html-pageno')).visibility),'hidden');
  pass({y});
}
session({observe:()=>{},execute:check,current:()=>stage}).catch(e=>{console.error(e);process.exitCode=1;});
