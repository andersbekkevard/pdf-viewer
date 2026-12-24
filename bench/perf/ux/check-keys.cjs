#!/usr/bin/env node
// Test layout-dependent symbols and measure the first visible response and
// the first exact image separately, including when the network is held.
'use strict';
const { session, pause } = require('./session.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const diagnostic=process.argv.includes('--diagnose');
let stage='setup';

function observe() {
  if (window!==top || location.protocol!=='file:') return;
  const records = window[Symbol.for('zoom-keys')] = [];
  const pf = () => document.getElementById('pf2');
  function read() {
    const root=document.getElementById('page-container');
    const z=Number(root.style.getPropertyValue('--pdf2html-zoom'));
    const width=pf().getBoundingClientRect().width*visualViewport.scale;
    const all=[...pf().querySelectorAll('img.bi')].filter(i=>i.complete && i.naturalWidth>1);
    const exact=all.length && all.every(i=>Math.abs(i.naturalWidth-i.getBoundingClientRect().width*devicePixelRatio*visualViewport.scale)<=1);
    return {z,width,exact:!!exact,images:all.length};
  }
  addEventListener('keydown',e=>{
    if (!e.metaKey||!pf()) return;
    const start=performance.now();
    const a={key:e.key,code:e.code,start,before:read(),blank:0,frames:0};
    records.push(a);
    function tick() {
      const pos=read(),ms=performance.now()-start;
      a.prevented=e.defaultPrevented;
      if (!pos.images) a.blank++;
      a.frames++;
      if (Math.abs(pos.width-a.before.width)>1) {
        a.first??=ms;
        a.firstFrame??=a.frames;
        a.firstExact??=pos.exact;
        if (pos.exact) {a.sharp=ms;a.after=pos;return;}
      }
      if(ms<3500) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  },true);
}

async function check({page,context,scratch,docs,log}) {
  const cdp=await context.newCDPSession(page);
  const file=path.join(scratch,'doc.pdf');
  if (process.env.PDFV_ZOOM_SAMPLE) fs.copyFileSync(process.env.PDFV_ZOOM_SAMPLE,file);
  else fs.writeFileSync(file,docs[0].pdf);
  await page.goto(pathToFileURL(file).href+'#page=2',{waitUntil:'commit'}).catch(e=>{
    if(!/interrupted|ERR_ABORTED/.test(e.message)) throw e;
  });
  await page.waitForFunction(()=>document.querySelector('#pf2[data-pdf2html-raster-state=ready] .t'));
  const send = async (key,code,vk) => {
    const data={key,code,modifiers:4,windowsVirtualKeyCode:vk};
    await cdp.send('Input.dispatchKeyEvent',{type:'rawKeyDown',...data});
    await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',...data});
  };
  async function test(label,key,code,vk,dir) {
    stage=label;
    await send(key,code,vk);
    await page.waitForFunction(()=>window[Symbol.for('zoom-keys')].at(-1)?.after,null,{timeout:4000});
    const a=await page.evaluate(()=>window[Symbol.for('zoom-keys')].at(-1));
    const ok=dir*(a.after.width-a.before.width)>0;
    log({stage,ok,...a});
    console.log(stage,ok?'OK':'REVERSED',a.before.z,'to',a.after.z,'first',a.first.toFixed(1),'frame',a.firstFrame,'sharp',a.sharp.toFixed(1));
    if (!diagnostic) {
      assert(a.prevented && ok,'incorrect key routing');
      assert.equal(a.blank,0);
      assert.equal(a.firstFrame,1,'missed the first paint');
      if (label.startsWith('NO ')) assert(a.firstExact,'a prepared step had to scale an image');
    }
  }
  await pause(600);
  // Norwegian macOS puts + on US Minus and - on US Slash.
  await test('NO plus','+','Minus',187,1);
  await test('NO minus','-','Slash',189,-1);
  await pause(600);
  await test('NO minus first','-','Slash',189,-1);
  await test('NO plus return','+','Minus',187,1);
  await test('US minus','-','Minus',189,-1);
  await test('US equal','=','Equal',187,1);
  await test('numpad plus','+','NumpadAdd',107,1);
  await test('numpad minus','-','NumpadSubtract',109,-1);
  await test('symbol beats Equal','-','Equal',189,-1);
  await test('symbol beats Minus','+','Minus',187,1);
  await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:1.35});
  await pause(600);
  await test('after pinch minus','-','Slash',189,-1);
  await test('after pinch plus','+','Minus',187,1);
  await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:2.15});
  await page.waitForFunction(()=>document.querySelector('#pf2[data-pdf2html-raster-state=ready] img.pdf2html-raster-tile'));
  await test('magnified plus','+','Minus',187,1);
  await test('magnified minus','-','Slash',189,-1);
  await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:1});
  await pause(500);
  // Hold every new reply long enough to distinguish a synchronous size
  // change from waiting for a raster or a keyup debounce.
  const pattern=/\/p\/\d+\/\d+(?:\/tile\/\d+\/\d+)?\.png$/;
  let stalled=0;
  const stall=async r=>{stalled++;await pause(280);await r.continue().catch(()=>{});};
  await context.route(pattern,stall);
  for(let i=0;i<4;i++) await test('cold plus '+i,'+','Minus',187,1);
  for(let i=0;i<4;i++) await test('reverse minus '+i,'-','Slash',189,-1);
  await context.unroute(pattern,stall);
  assert(stalled>0);
  log({stage:'finished',stalled});
}
session({observe,execute:check,current:()=>stage}).catch(e=>{console.error(e);process.exitCode=1;});
