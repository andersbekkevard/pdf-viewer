#!/usr/bin/env node
// Interleave real Ctrl+wheel pinch input, browser scrolling and zoom keys.
// Reopen already magnified, where no previous full page is in memory.
'use strict';
const {session,pause}=require('./session.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');

let stage='setup';
const diagnostic=process.argv.includes('--diagnose');
const rootId='page-container';
async function check({page,context,scratch,docs,log}) {
  const file=path.join(scratch,'gesture.pdf');
  const displays=process.argv.includes('--displays');
  const doc=docs.find(d=>d.name===(process.env.PDFV_PINCH_DOC||(displays?'report':'book')));
  fs.writeFileSync(file,doc.pdf);
  const url=pathToFileURL(file).href;
  const cdp=await context.newCDPSession(page);
  const key=k=>page.keyboard.press(k);
  const n=Math.floor(doc.pages/2);
  const id='pf'+n.toString(16);
  const read=(root)=>Number(root.style.getPropertyValue('--pdf2html-zoom'));
  async function go(href) {
    await page.goto(href,{waitUntil:'commit'}).catch(e=>{
      if (!/interrupted|ERR_ABORTED/.test(e.message)) throw e;
    });
  }
  async function settled(target) {
    await page.waitForFunction(({id,target})=>{
      const root=document.getElementById('page-container'),p=document.getElementById(id);
      const z=Number(root?.style.getPropertyValue('--pdf2html-zoom'));
      if (!root || !p || p.dataset.pdf2htmlRasterState!=='ready' ||
          (target && Math.abs(z-target)>.003) || root.classList.contains('pdf2html-zoom-moving')) return false;
      const rect=p.getBoundingClientRect();
      const imgs=[...p.querySelectorAll('img.bi')].filter(i=>i.naturalWidth>1);
      return rect.top<innerHeight/2 && rect.bottom>innerHeight/2 && imgs.length>0 &&
        imgs.every(i=>Math.abs(i.getBoundingClientRect().width*devicePixelRatio-i.naturalWidth)<1.1);
    },{id,target},{timeout:6500});
    return page.locator('#'+rootId).evaluate(read);
  }
  async function gesture(label,scaleFactor,{x=728,y=382,speed=230,burst=false}={}) {
    stage=label;
    await page.evaluate(({id,x,y})=>{
      const p=document.getElementById(id);
      const root=document.getElementById('page-container');
      const toggle=document.getElementById('pdf2html-toggle');
      const report=window[Symbol.for('pinch')]={
        frames:[],time:performance.now(),wheel:0,handled:0,
        tiles:p.querySelectorAll('img.pdf2html-raster-tile').length,
        backdrop:!!p.querySelector('img[data-reader-raster]').style.background,
      };
      function wheel(event) {
        if (!event.ctrlKey) return;
        report.wheel++;
        if (event.defaultPrevented) report.handled++;
      }
      window.addEventListener('wheel',wheel);
      function frame(t) {
        if (report.done) {window.removeEventListener('wheel',wheel);return;}
        const rect=p.getBoundingClientRect(),box=toggle.getBoundingClientRect();
        const z=Number(root.style.getPropertyValue('--pdf2html-zoom'));
        const a=report.frames[0];
        const tx=(x-rect.left)/rect.width,ty=(y-rect.top)/rect.height;
        const dx=a?Math.abs(tx-a.tx)*rect.width:0,dy=a?Math.abs(ty-a.ty)*rect.height:0;
        const drift=Math.max(Math.abs(box.left-10),Math.abs(box.top-10),Math.abs(box.width-32));
        const missing=!p.querySelector('img[data-reader-raster]').style.background &&
            ![...p.querySelectorAll('img.bi')].some(i=>i.naturalWidth>1 && i.complete);
        const moving=root.classList.contains('pdf2html-zoom-moving');
        report.frames.push({t,z,tx,ty,dx,dy,drift,v:visualViewport.scale,missing,moving});
        requestAnimationFrame(frame);
      }
      frame(performance.now());
    },{id,x,y});
    if (burst) {
      // DevTools takes the wheel distance in device pixels, the DOM
      // reports the corresponding CSS-pixel delta.
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,modifiers:2,
        deltaX:0,deltaY:-100*Math.log(scaleFactor)});
    } else {
      await cdp.send('Input.synthesizePinchGesture',{x,y,scaleFactor,relativeSpeed:speed,gestureSourceType:'mouse'});
    }
    const before=await page.evaluate(()=>window[Symbol.for('pinch')].frames[0].z);
    const actual=await settled(before*scaleFactor);
    // Record the first frame after the checked replacement is visible,
    // even when the settling observer runs before our frame callback.
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>resolve())));
    const data=await page.evaluate(()=>{
      const report=window[Symbol.for('pinch')];
      report.done=true;
      return report;
    });
    const {frames,...meta}=data;
    const motion=frames.filter((f,i)=>i && Math.abs(frames[i-1].z-f.z)>.00001);
    // The first sample is synchronous. Start with the first pair of real
    // animation frames and include time spent waiting for sharp replacement
    // pixels. Even small zoom increments can be separated by a long stall.
    const gaps=frames.slice(2).map((f,i)=>f.t-frames[i+1].t).sort((a,b)=>a-b);
    const last=motion.at(-1);
    const sharp=last && frames.find(f=>f.t>=last.t && !f.moving && !f.missing);
    const summary={stage,...meta,before,actual,steps:motion.length,
      sharpAfterMs:sharp?sharp.t-last.t:null,
      p95FrameMs:gaps[Math.ceil(gaps.length*.95)-1],maxFrameMs:gaps.at(-1),
      largestStep:Math.max(...frames.map((f,i)=>i?Math.abs(f.z/frames[i-1].z-1):0)),
      drift:Math.max(...frames.map(f=>f.drift)),native:frames.filter(f=>f.v!==1).length,
      dx:Math.max(...frames.map(f=>f.dx)),dy:Math.max(...frames.map(f=>f.dy)),
      missing:frames.filter(f=>f.missing).length};
    log({...summary,frames});
    console.log(JSON.stringify(summary));
    if(!diagnostic) {
      assert(summary.wheel>0 && summary.handled===summary.wheel && !summary.native,'browser handled pinch');
      assert(summary.drift<.01 && !summary.missing,'control moved or page disappeared');
      if (burst) assert.equal(summary.wheel,1,'expected a single coalesced event');
      assert(summary.steps>=6 && summary.largestStep<.05,'discrete motion on '+label);
      assert(Number.isFinite(summary.sharpAfterMs),'no final decoded frame on '+label);
      assert(summary.maxFrameMs<1000,'one-second frame stall on '+label);
      assert(summary.dx<2 && summary.dy<2,'pointer drift on '+label);
    }
    return actual;
  }

  await go(url+'#page='+n);
  const initial=await settled();
  await key(':');
  await page.locator('#pdf2html-palette-input').fill('zoom 3.35');
  await key('Enter');
  await settled(3.35);
  await page.evaluate(()=>document.getElementById('page-container').scrollBy(410,290));
  await page.waitForFunction(()=>document.documentElement.dataset.readerText==='complete');
  if (displays) {
    // Move a live tab across pixel densities without reloading it. Use
    // the same physical wheel distance on every screen, including a
    // coalesced pinch bigger than a typical Ctrl+wheel notch.
    for (const ratio of [1,1.25,1.5,2,2.5,3]) {
      stage='switch to '+ratio;
      await cdp.send('Emulation.setDeviceMetricsOverride',
        {...page.viewportSize(),deviceScaleFactor:ratio,mobile:false});
      await settled(3.35);
      await gesture('in '+ratio,1.32);
      await gesture('out '+ratio,1/1.32);
      await gesture('fast '+ratio,2.6,{burst:true});
      await gesture('reverse '+ratio,1/2.6,{burst:true});
      for (const deltaY of [100,-100,120,-120]) {
        stage='wheel '+deltaY+' on '+ratio;
        await cdp.send('Input.dispatchMouseEvent',
          {type:'mouseWheel',modifiers:2,x:728,y:382,deltaX:0,deltaY});
        const zoom=await settled(deltaY>0 ? 3.35*.9 : 3.35);
        log({stage,ratio,deltaY,zoom});
      }
    }
    return;
  }
  await pause(450);
  await go('about:blank');
  await go(url);
  await settled(3.35);
  await pause(240);
  const large=await gesture('reopened tiled page',1.3);
  await key('Meta+-');
  const step=await settled(Math.round(large*.9*1000)/1000);
  await gesture('out after minus',.76);
  await key('Meta+=');
  const after=await settled(Math.round(step*.76/.9*1000)/1000);
  await gesture('in after plus',1.26);
  await gesture('out to whole image',2.3/(after*1.26));
  await gesture('coalesced pinch',1.32,{burst:true});
  await key('Meta+0');
  await settled(initial);
  log({stage:'fit',initial});
}
session({observe:()=>{},execute:check,current:()=>stage}).catch(e=>{console.error(e);process.exitCode=1;});
