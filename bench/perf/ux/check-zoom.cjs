#!/usr/bin/env node
// Compare actual Chrome frames with decoded lossless pages. Intercept both
// full-page and tile responses so even a fast machine shows the transition.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const { session, pause } = require('./session.cjs');

let stage = 'setup';
const diagnostic = process.argv.includes('--diagnose');

async function pixels(screenshot) {
  const shot = new Image();
  shot.src = 'data:image/png;base64,' + screenshot;
  await shot.decode();
  const canvas = document.createElement('canvas');
  const w = canvas.width = shot.naturalWidth, h = canvas.height = shot.naturalHeight;
  const c = canvas.getContext('2d', {willReadFrequently:true});
  c.drawImage(shot,0,0);
  const painted = c.getImageData(0,0,w,h).data;
  const pf = document.getElementById('pf2');
  const {scale, offsetLeft, offsetTop} = visualViewport;
  const ratio = devicePixelRatio * scale;
  // The outer sheet clips against the browser background. Keep the
  // original three-pixel margin there, never at an internal tile join.
  const sheet = pf.getBoundingClientRect();
  const x0 = Math.round((Math.round(sheet.left)-offsetLeft)*ratio);
  const y0 = Math.round((Math.round(sheet.top)-offsetTop)*ratio);
  const x1 = x0+Math.round(sheet.width*ratio), y1 = y0+Math.round(sheet.height*ratio);
  const offsets = [-1,0,1].flatMap(y=>[-1,0,1].map(x=>4*(y*w+x)));
  const diffs = offsets.map(()=>0);
  let checked = 0, ink = 0, scaled = 0;
  let firstTile, gridError = 0;
  const surfaces = [];
  for (const img of pf.querySelectorAll('img.bi')) {
    if (!img.complete || img.naturalWidth < 2) continue;
    const rect = img.getBoundingClientRect();
    let x = (rect.left - offsetLeft)*ratio, y = (rect.top - offsetTop)*ratio;
    const tile = img.classList.contains('pdf2html-raster-tile');
    if (tile) {
      // Round one shared origin. At 1.5×, neighboring edges measured
      // as -1.5 and 1022.49994 would round to only 1023 pixels apart.
      // Require exact tile spacing and include the seams in the comparison.
      firstTile ??= {x,y};
      const dx = Math.round((x-firstTile.x)/1024)*1024;
      const dy = Math.round((y-firstTile.y)/1024)*1024;
      gridError = Math.max(gridError,Math.abs(x-firstTile.x-dx),Math.abs(y-firstTile.y-dy));
      x = Math.round(firstTile.x)+dx;
      y = Math.round(firstTile.y)+dy;
    } else {
      x = Math.round(x);
      y = Math.round(y);
    }
    const left = Math.max(128,x,tile ? x0+3 : x+3), top = Math.max(128,y,tile ? y0+3 : y+3);
    const right = Math.min(w-128,x+img.naturalWidth,(tile ? x1 : x+img.naturalWidth)-3);
    const bottom = Math.min(h-128,y+img.naturalHeight,(tile ? y1 : y+img.naturalHeight)-3);
    if (left>=right || top>=bottom) continue;
    const sw=right-left, sh=bottom-top;
    if (Math.abs(rect.width*ratio - img.naturalWidth) > 1 ||
        Math.abs(rect.height*ratio - img.naturalHeight) > 1) scaled++;
    surfaces.push([x,y,img.naturalWidth,img.naturalHeight,Math.round(rect.width*ratio),Math.round(rect.height*ratio)]);
    c.drawImage(img,x-left,y-top);
    const ref = c.getImageData(0,0,sw,sh).data;
    for (let r=0; r<sh; r++) for (let col=0; col<sw; col++) {
      const i=4*(r*sw+col), j=4*((top+r)*w+left+col);
      checked++;
      if (ref[i]<192 || ref[i+1]<192 || ref[i+2]<192) ink++;
      for (let k=0;k<offsets.length;k++) {
        const q=j+offsets[k];
        if (Math.abs(painted[q]-ref[i])>1 || Math.abs(painted[q+1]-ref[i+1])>1 ||
            Math.abs(painted[q+2]-ref[i+2])>1) diffs[k]++;
      }
    }
  }
  const zoom=Number(document.getElementById('page-container').style.getPropertyValue('--pdf2html-zoom'));
  return {zoom, ratio, w, h, checked, ink, mismatched:Math.min(...diffs), scaled, gridError, surfaces};
}

async function verify({page,context,log,scratch,docs}) {
  const file = path.join(scratch,'sample.pdf');
  if (process.env.PDFV_ZOOM_SAMPLE) fs.copyFileSync(process.env.PDFV_ZOOM_SAMPLE,file);
  else fs.writeFileSync(file,docs.find(d=>d.name==='report').pdf);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride',{...page.viewportSize(),deviceScaleFactor:2,mobile:false});
  const key = k=>page.keyboard.press(k);
  async function grab(label) {
    // Keep the actual device scaling. Playwright's screenshot API resets it.
    const {data} = await cdp.send('Page.captureScreenshot',{format:'png'});
    const result = await page.evaluate(pixels,data);
    log({stage,label,...result});
    console.log(stage,label,JSON.stringify(result).slice(0,205));
    if (!diagnostic) {
      assert(result.ink>100 && result.checked>10000,'no visible text');
      assert(result.gridError<.01,'the tiles did not share a common pixel grid');
      assert.equal(result.scaled,0,'a bitmap was enlarged or reduced');
      assert.equal(result.mismatched,0,'pixel values changed in the compositor');
    }
    return result;
  }
  async function settle(target) {
    await page.waitForFunction(({target,diagnostic})=>{
      const pf = document.getElementById('pf2');
      const root = document.getElementById('page-container');
      const z = Number(root?.style.getPropertyValue('--pdf2html-zoom'));
      const r = devicePixelRatio * visualViewport.scale;
      if (!diagnostic && !Array.from(pf?.querySelectorAll('img.bi')||[]).some(img=>
          img.complete && img.naturalWidth>1 && Math.abs(img.getBoundingClientRect().width*r-img.naturalWidth)<=1)) return false;
      return !root?.classList.contains('pdf2html-zoom-moving') &&
        (target==null || Math.abs(z-target)<.0001) && pf?.dataset.pdf2htmlRasterState==='ready' &&
        !!pf.querySelector('.t') && !!document.getElementById('pdf2html-pageno-current') &&
        !document.getElementById('pdf2html-palette');
    },{target,diagnostic});
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
  }
  async function set(z) {
    await key(':');
    await page.locator('#pdf2html-palette-input').fill('zoom '+z);
    await key('Enter');
  }
  await page.goto(pathToFileURL(file).href+'#page=2',{waitUntil:'commit'}).catch(e=>{
    if(!/interrupted|ERR_ABORTED/.test(e.message)) throw e;
  });
  await settle(null);
  await page.mouse.move(35,350);
  if (process.argv.includes('--fractional')) {
    await page.evaluate(()=>{document.getElementById('page-container').scrollTop+=90;});
    for (const ratio of [1.5,1.25,1.75,1.2,1.6,2.5,2]) {
      stage='display '+ratio;
      const resize=width=>cdp.send('Emulation.setDeviceMetricsOverride',
        {width,height:681,deviceScaleFactor:ratio,mobile:false});
      await resize(1033);
      await settle(null);
      await set(1.5);
      await settle(1.5);
      await grab('centered');
      // Centering can move by half a CSS pixel without a new raster.
      for (const width of [1031,1032,1035]) {
        await resize(width);
        await settle(1.5);
        await grab('resize '+width);
      }
      for (const dy of [1,19,40]) {
        await page.evaluate(n=>{document.getElementById('page-container').scrollTop+=n;},dy);
        await settle(1.5);
        await grab('scroll '+dy);
      }
      await set(6.33);
      await settle(6.33);
      const tiled=await grab('tiled');
      assert(tiled.surfaces.length>1,'no tile boundary visible');
      for (const step of [1,158]) {
        await page.evaluate(n=>{document.getElementById('page-container').scrollBy(n,n);},step);
        await settle(6.33);
        await grab('pan '+step);
      }
      await set(1.5);
      await settle(1.5);
      await page.evaluate(()=>{
        const root=document.getElementById('page-container');
        root.scrollTop+=document.getElementById('pf2').getBoundingClientRect().top+93;
      });
      await settle(1.5);
      await grab('return');
    }
    return;
  }
  if (process.argv.includes('--matrix')) {
    await page.evaluate(()=>{document.getElementById('page-container').scrollTop+=90;});
    // Return to 2x after moving between displays. A previous density must
    // never be left on screen, even at a nearly identical fractional zoom.
    for (const ratio of [2,1.5,1.25,1.75,1,2.5,3,2]) {
      stage='switch display to '+ratio;
      await cdp.send('Emulation.setDeviceMetricsOverride',{width:1033,height:681,deviceScaleFactor:ratio,mobile:false});
      await settle(null);
      await grab('sharp');
      for (const z of [1.721,1.826,1.829,1.482,1.646,1.881,1.371,1.33,1.5]) {
        stage='display '+ratio+' zoom '+z;
        await set(z);
        await settle(z);
        await grab('sharp');
      }
    }
    for (const pageScaleFactor of [1.13,1.256,1.352,1.57,1.8,2.31,2.78,3.1,3.7,4.1]) {
      stage='pinch '+pageScaleFactor;
      await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor});
      await settle(1.5);
      await grab('sharp');
    }
    return;
  }
  stage = 'initial';
  await grab('sharp');
  stage = 'fractional';
  await set(1.829);
  await settle(1.829);
  await grab('sharp');
  stage = 'scroll';
  await page.evaluate(()=>{document.getElementById('page-container').scrollTop+=140;});
  await settle(1.829);
  await grab('sharp');
  const scale = async pageScaleFactor => {
    await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor});
    if (diagnostic) await pause(480);
    await settle(null);
  };
  stage = 'pinch';
  await scale(1.352);
  await grab('sharp');
  await scale(1);
  await grab('reset');

  // Count every frame including misses, regardless of screenshot speed.
  await page.evaluate(() => {
    const audit = window[Symbol.for('zoom-audit')] = {
      frames:0, blank:0, scaled:0, activeStep:0, mixed:0, sizes:[]
    };
    function tick() {
      const pf = document.getElementById('pf2');
      const z = document.getElementById('page-container').style.getPropertyValue('--pdf2html-zoom');
      if (audit.sizes.at(-1)!==z) audit.sizes.push(z);
      const imgs = Array.from(pf.querySelectorAll('img.bi')).filter(img=>img.naturalWidth>1 && img.complete);
      audit.frames++;
      if (!imgs.length) audit.blank++;
      if (pf.dataset.pdf2htmlRasterState!=='ready') audit.mixed++;
      for (const img of imgs) {
        const b=img.getBoundingClientRect(), r=devicePixelRatio*visualViewport.scale;
        if (Math.abs(b.width*r-img.naturalWidth)>1 || Math.abs(b.height*r-img.naturalHeight)>1) {
          audit.scaled++;
          if (document.getElementById('page-container').classList.contains('pdf2html-zoom-moving')) audit.activeStep++;
          break;
        }
      }
      requestAnimationFrame(tick);
    }
    tick();
  });
  const raster = /\/p\/\d+\/\d+(?:\/tile\/\d+\/\d+)?\.png$/;
  async function hold(target,action=()=>set(target)) {
    stage = 'delayed '+target;
    const before = await page.evaluate(()=>document.getElementById('page-container').style.getPropertyValue('--pdf2html-zoom'));
    let release, seen = 0;
    const gate = new Promise(r=>{release=r;});
    async function delay(route) {
      if (route.request().url().includes('/p/2/')) {
        seen++;
        await gate;
      }
      await route.continue().catch(()=>{});
    }
    await context.route(raster,delay);
    try {
      await action();
      await pause(240);
      assert(seen>0,'no delayed page-two requests');
      const {zoom} = await grab('during');
      if (!diagnostic) assert.equal(zoom,Number(before),'previous layout changed while waiting');
    } finally {
      release();
      await context.unroute(raster,delay);
    }
    await settle(target);
    await grab('after');
  }
  await hold(2.137);
  await hold(5.12);
  await hold(6.33);
  const audit = () => page.evaluate(()=>window[Symbol.for('zoom-audit')]);
  // Arm the stall before the previous screenshot. Capturing a long book
  // can take longer than the idle prefetch timer, making the first key
  // a fully decoded (warm) step. This case requires a cold key burst.
  const firstWidth=await page.evaluate(()=>Math.ceil(
    parseFloat(document.getElementById('pf2').style.width)*devicePixelRatio*(Math.round(1.721/.9*1000)/1000)));
  const firstStep=new RegExp('/p/2/'+firstWidth+'\\.png$');
  let releaseStep;
  const stepGate=new Promise(ok=>{releaseStep=ok;});
  async function delayStep(route) {
    await stepGate;
    await route.continue().catch(()=>{});
  }
  await page.route(firstStep,delayStep);
  try {
    await hold(1.721);
    const stationary = await audit();
    log({stage:'absolute commands',...stationary});
    if (!diagnostic) assert.equal(stationary.scaled,0);
    await hold(2.36,async()=>{
      await key('Meta+=');
      await key('Meta+=');
      await key('Meta+-');
      await set(2.36);
    });
  } finally {
    releaseStep();
    await page.unroute(firstStep,delayStep);
  }
  // The discrete commands and trackpad must use the same reader scale.
  const commands = await audit();
  log({stage:'commands',...commands});
  if (!diagnostic) {
    assert.equal(commands.scaled,commands.activeStep,'a stale step persisted after keyboard motion');
    assert(!await page.locator('#page-container.pdf2html-zoom-moving').count());
  }
  const point={x:676,y:420};
  for (const [scaleFactor,target] of [[1.4,1.4],[1/1.4,1]]) {
    stage = 'trackpad '+target;
    await page.evaluate(point=>{
      const samples=window[Symbol.for('motion')] = [];
      function tick(){
        if (!samples.stopped) {
          const pf=document.getElementById('pf2');
          const z=Number(document.getElementById('page-container').style.getPropertyValue('--pdf2html-zoom'));
          const r=visualViewport.scale;
          const imgs=[...pf.querySelectorAll('img.bi')].filter(img=>img.naturalWidth>1);
          const box=pf.getBoundingClientRect();
          const left=(visualViewport.offsetLeft+point.x/r-box.left)/box.width;
          const top=(visualViewport.offsetTop+point.y/r-box.top)/box.height;
          samples.push([performance.now(),z,r,left,top,
            pf.dataset.pdf2htmlRasterState==='ready' && imgs.length>0 && imgs.every(img=>
              img.complete && Math.abs(img.getBoundingClientRect().width*devicePixelRatio*r-img.naturalWidth)<1),
            box.width*r,box.height*r]);
          requestAnimationFrame(tick);
        }
      }
      tick();
    },point);
    await cdp.send('Input.synthesizePinchGesture',{...point,scaleFactor,relativeSpeed:160,gestureSourceType:'mouse'});
    await settle(null);
    const frames=await page.evaluate(()=>{
      const log=window[Symbol.for('motion')];
      log.stopped=true;
      return log.slice();
    });
    const a=frames[0], b=frames.at(-1);
    const motion=frames.filter((f,i)=>i && Math.abs(f[2]*f[1]-frames[i-1][2]*frames[i-1][1])>.0001);
    const steps=motion.length;
    const change=frames.map((f,i)=>i?Math.abs(f[2]*f[1]/(frames[i-1][2]*frames[i-1][1])-1):0);
    const largestStep=Math.max(...change);
    const lag=motion.length ? frames.find(f=>f[0]>=motion.at(-1)[0] && f[5])?.[0]-motion.at(-1)[0]:null;
    const dx = Math.max(...frames.map(f=>Math.abs(a[3]-f[3])*f[6]));
    const dy = Math.max(...frames.map(f=>Math.abs(a[4]-f[4])*f[7]));
    const result={stage,scale:b[1],viewport:b[2],steps,largestStep,lag,dx,dy};
    log({...result,frames});
    console.log(JSON.stringify(result));
    if (!diagnostic) {
      assert(frames.every(f=>f[2]===1),'pinch magnified browser chrome');
      assert(Math.abs(b[1]-2.36*target)<.002,'pinch missed the requested page scale');
      assert(steps>=12 && largestStep<.065,'pinch jumped between discrete sizes');
      assert(Number.isFinite(lag),'no sharp frame after pinch');
      assert(dx<2 && dy<2,'pointer moved');
    }
    await grab('sharp');
  }
  stage = 'summary';
  const stats = await page.evaluate(()=>window[Symbol.for('zoom-audit')]);
  log({stage,...stats});
  console.log(stage,JSON.stringify(stats));
  if (!diagnostic) {
    assert(stats.frames>30);
    assert.equal(stats.blank,0);
    assert.equal(stats.mixed,0);
    assert.equal(stats.scaled,stats.activeStep,'a stale step persisted after pinch');
    assert(stats.sizes.length>=commands.sizes.length+24,'missing smooth page scale changes');
  }
  // Force newly exposed tiles to wait while a native pan reveals them.
  // The previous full-page image must remain underneath until they decode.
  stage='pan while tiles load';
  await scale(2);
  await grab('before');
  let count=0, release;
  const gate=new Promise(r=>{release=r;});
  async function delayTile(request) {
    if (request.request().url().includes('/tile/')) {
      count++;
      await gate;
    }
    await request.continue().catch(()=>{});
  }
  await context.route(raster,delayTile);
  try {
    const left=await page.evaluate(()=>visualViewport.offsetLeft);
    await cdp.send('Input.synthesizeScrollGesture',{x:13,y:13,xDistance:-448,yDistance:0,
      speed:2000,gestureSourceType:'mouse'});
    await pause(100);
    const pan=await page.evaluate(()=>{
      const pf=document.getElementById('pf2');
      const base=pf.querySelector('img[data-reader-raster]');
      const missing=[...pf.querySelectorAll('img.pdf2html-raster-tile')].filter(img=>img.naturalWidth<=1);
      return {left:visualViewport.offsetLeft,state:pf.dataset.pdf2htmlRasterState,
        underlay:getComputedStyle(base).backgroundImage!=='none',missing:missing.length};
    });
    log({stage,count,left,pan});
    if (!diagnostic) {
      assert(pan.left-left>50 && count && pan.missing,'no pan or no delayed tiles');
      assert(pan.underlay && pan.state==='loading','white uncovered area during pan');
    }
  } finally {
    release();
    await context.unroute(raster,delayTile);
  }
  await settle(2.36);
  await grab('after');
  await scale(1);
  await grab('return');
}
session({ observe:()=>{}, execute:verify, current:()=>stage })
  .catch(e=>{console.error(e);process.exitCode=1;});
