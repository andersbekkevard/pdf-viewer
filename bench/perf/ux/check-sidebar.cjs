#!/usr/bin/env node
// Exercise reader and browser magnification, page feedback and fixed controls.
'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {session,pause}=require('./session.cjs');
let stage='setup';
const diagnostic=process.argv.includes('--diagnose');
async function check({page,context,scratch,docs,log}) {
  const file=path.join(scratch,'pages.pdf');
  fs.writeFileSync(file,docs[0].pdf);
  const cdp=await context.newCDPSession(page);
  await page.goto(pathToFileURL(file).href,{waitUntil:'commit'}).catch(e=>{
    if (!/interrupted|ERR_ABORTED/.test(e.message)) throw e;
  });
  await page.waitForFunction(()=>document.querySelector('#pf1[data-pdf2html-raster-state=ready] .t'));
  await page.evaluate(()=>{
    const samples=window[Symbol.for('controls')]=[];
    function tick(){
      const v=visualViewport,s=v.scale;
      const open=document.body.classList.contains('sidebar-shown');
      const b=document.getElementById(open?'sidebar':'pdf2html-toggle').getBoundingClientRect();
      const pill=document.getElementById('pdf2html-pageno');
      const sides=pill.querySelectorAll('.side:not([hidden])').length;
      const center=(sides===1?pill:pill.querySelector('.center')).getBoundingClientRect(),style=getComputedStyle(pill);
      const c={n:Number(pill.querySelector('.cur').textContent),alpha:+style.opacity,
        shown:style.visibility==='visible',clickable:style.pointerEvents!=='none',
        dx:(center.left+center.width/2-v.offsetLeft)*s-innerWidth/2,
        y:(pill.getBoundingClientRect().top-v.offsetTop)*s};
      const root=document.getElementById('page-container');
      const z=Number(root.style.getPropertyValue('--pdf2html-zoom'));
      samples.push({open,s,c,z,sx:root.scrollLeft,sy:root.scrollTop,x:(b.left-v.offsetLeft)*s,y:(b.top-v.offsetTop)*s,
        w:b.width*s,h:b.height*s,left:v.offsetLeft,top:v.offsetTop,t:performance.now()});
      requestAnimationFrame(tick);
    }
    tick();
  });
  async function measure(name) {
    stage=name;
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
    const samples=await page.evaluate(()=>window[Symbol.for('controls')].splice(0));
    const last=samples.at(-1);
    const distances=samples.map(m=>Math.max(Math.abs(m.x-(m.open?0:10)),Math.abs(m.y-(m.open?0:10))));
    const drift=Math.max(...distances),error=distances.at(-1);
    const result={stage,count:samples.length,drift,error,...last};
    console.log(JSON.stringify(result));
    log({...result,samples});
    if (process.env.PDFV_FILMSTRIP) {
      const {data}=await cdp.send('Page.captureScreenshot',{format:'png'});
      fs.writeFileSync(path.join(process.env.PDFV_FILMSTRIP,stage+'.png'),Buffer.from(data,'base64'));
    }
    if (!diagnostic) {
      assert(error<.5,'left the viewport corner');
      assert(drift<1,'moved during gesture');
      if (name!=='browser' && name!=='browser-pan') {
        assert(samples.every(m=>m.s===1),'browser magnified during reader zoom');
        assert(drift<.01,'sidebar moved during reader zoom');
      }
      if(!last.open) assert(Math.abs(last.w-32)<.5 && Math.abs(last.h-32)<.5,'button changed size');
      else assert(Math.abs(last.w-280)<2 && Math.abs(last.h-878)<2,'panel changed size');
    }
    return last;
  }
  async function pinch(scaleFactor,relativeSpeed=330) {
    const s=await page.evaluate(()=>visualViewport.scale);
    await cdp.send('Input.synthesizePinchGesture',{x:Math.round(885/s),y:Math.round(535/s),
      scaleFactor,relativeSpeed,gestureSourceType:'mouse'});
  }
  function hidden(c) {
    assert(!c.shown && !c.clickable && c.alpha===0,'hidden counter intercepts input or is visible');
  }
  function shown(c,n) {
    assert(c.shown && c.clickable && c.alpha===1 && c.n===n,'counter did not show the landing page');
    assert(Math.abs(c.dx)<1 && Math.abs(c.y-14)<1,'counter moved away from the top center');
  }
  async function step(key,n) {
    await page.keyboard.press(key);
    await page.waitForFunction(n=>+document.getElementById('pdf2html-pageno-current').textContent===n,n,{timeout:1800});
  }
  async function waitHidden() {
    await page.waitForFunction(()=>getComputedStyle(document.getElementById('pdf2html-pageno')).visibility==='hidden',
      null,{timeout:2400});
  }
  async function waitFade() {
    await page.waitForFunction(()=>{
      const alpha=+getComputedStyle(document.getElementById('pdf2html-pageno')).opacity;
      return alpha>0 && alpha<1;
    },null,{timeout:2400});
  }
  hidden((await measure('initial')).c);
  await page.keyboard.press('ArrowDown');
  hidden((await measure('same-page')).c);
  await step('ArrowRight',2);
  shown((await measure('next')).c,2);
  assert.equal(await page.locator('#pdf2html-pageno').getAttribute('aria-label'),'Open pages, page 2 of 24');
  await pause(620);
  await step('e',3);
  await pause(515);
  shown((await measure('another')).c,3);
  await waitFade();
  await step('q',2);
  shown((await measure('reversed-during-fade')).c,2);
  await waitHidden();
  const fading=await page.evaluate(()=>window[Symbol.for('controls')].filter(m=>m.c.alpha>0 && m.c.alpha<1).length);
  assert(fading>0,'no intermediate fade frame');
  hidden((await measure('settled')).c);
  // A repeated destination and movement within the page leave it hidden.
  await page.keyboard.press(':');
  await page.keyboard.type('2');
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  hidden((await measure('same-destination')).c);
  await page.keyboard.press('ArrowUp');
  await page.emulateMedia({reducedMotion:'reduce'});
  await step('ArrowLeft',1);
  shown((await measure('reduced-motion')).c,1);
  await waitHidden();
  assert(await page.evaluate(()=>window[Symbol.for('controls')].every(m=>m.c.alpha===0 || m.c.alpha===1)),'motion was not reduced');
  hidden((await measure('reduced-settled')).c);
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.keyboard.press('Meta+Shift+Period');
  const initial=await measure('pinned');
  shown(initial.c,1);
  stage='painted button';
  // Compare the actual icon as paper replaces the dark gutter behind it.
  // DOM rectangles alone miss compositor movement between UI callbacks.
  const pictures=[];
  async function captureButton() {
    // A DevTools clip temporarily changes the viewport and interferes
    // with the input itself. Crop only after the gesture has ended.
    const {data}=await cdp.send('Page.captureScreenshot',{format:'png'});
    pictures.push(data);
  }
  await captureButton();
  let moving=true;
  await Promise.all([
    pinch(1.82,155).finally(()=>{moving=false;}),
    (async()=>{while(moving && pictures.length<14) await captureButton();})(),
  ]);
  await captureButton();
  const icon=await page.evaluate(async pictures=>{
    let ref,changed=0,contrast=0;
    for(const picture of pictures) {
      const bytes=Uint8Array.fromBase64(picture);
      const img=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
      const ratio=img.width/innerWidth;
      const size=24*ratio;
      const ctx=new OffscreenCanvas(size,size).getContext('2d');
      ctx.drawImage(img,-14*ratio,-14*ratio);
      const pix=ctx.getImageData(0,0,size,size).data;
      img.close();
      if (!ref) {
        ref=pix;
        const red=pix.filter((_,i)=>i%4===0);
        contrast=Math.max(...red)-Math.min(...red);
      } else if (ref.length!==pix.length || ref.some((v,i)=>v!==pix[i])) changed++;
    }
    const paper=document.getElementById('pf1').getBoundingClientRect();
    return {frames:pictures.length,contrast,changed,overPaper:paper.left<=14 && paper.top<=14};
  },pictures);
  log({stage,...icon});
  assert(icon.overPaper && icon.frames>=3 && icon.contrast>70,'did not capture the icon over the paper');
  assert.equal(icon.changed,0,'the painted button moved or changed color');
  const large=await measure('pinch');
  shown(large.c,1);
  assert(Math.abs(large.z/initial.z-1.82)<.002);
  // Normal two-finger scrolling/panning must still go to the document.
  await cdp.send('Input.synthesizeScrollGesture',{x:750,y:440,
    xDistance:148,yDistance:101,speed:1024,gestureSourceType:'mouse'});
  await pause(120);
  const moved=await measure('pan');
  shown(moved.c,1);
  if (!diagnostic) assert(Math.abs(large.sx-moved.sx)+Math.abs(large.sy-moved.sy)>20,'no pan');
  stage='open';
  await page.evaluate(()=>{
    window.addEventListener('click',e=>{
      if (e.isTrusted) window[Symbol.for('hit')]=[e.clientX,e.clientY,e.target.closest('button')?.id,e.target.tagName,e.isTrusted];
    },true);
  });
  // DevTools mouse coordinates start at the visual viewport origin
  // but are expressed in unscaled page CSS pixels.
  await page.mouse.click(26/moved.s,26/moved.s);
  const hit=await page.evaluate(()=>window[Symbol.for('hit')]);
  log({stage,hit});
  assert(hit?.[4] && hit[2]==='pdf2html-toggle','the corner click missed the button');
  await page.waitForSelector('body.sidebar-shown',{timeout:1500});
  await measure('panel');
  await pinch(1.15);
  const panel=await measure('panel-pinch');
  assert(Math.abs(panel.z/large.z-1.15)<.002);
  const close=await page.evaluate(()=>{
    const b=document.querySelector('.pdf2html-sidebar-close').getBoundingClientRect(),v=visualViewport;
    return {x:b.left+b.width/2-v.offsetLeft,y:b.top+b.height/2-v.offsetTop};
  });
  stage='close';
  await page.mouse.click(close.x,close.y);
  await page.waitForSelector('body.sidebar-shown',{state:'hidden',timeout:1500});
  await measure('closed');
  await pinch(1/(1.82*1.15));
  const small=await measure('return');
  assert(Math.abs(small.z-initial.z)<.002);
  shown(small.c,1);
  await page.keyboard.press('Meta+Shift+Period');
  await waitHidden();
  hidden((await measure('unpin')).c);
  await page.mouse.click(26,26);
  await page.waitForSelector('body.sidebar-shown',{timeout:1500});
  await measure('return-panel');
  await page.keyboard.press('Escape');
  await page.waitForSelector('body.sidebar-shown',{state:'hidden',timeout:1500});
  // Show 50px more than half of the first page. A pinch on the lower
  // page should change the counter only when that page takes over.
  await page.evaluate(()=>{
    const root=document.getElementById('page-container');
    root.scrollTop+=document.getElementById('pf2').getBoundingClientRect().top-innerHeight/2-50;
  });
  hidden((await measure('boundary')).c);
  const top=await page.evaluate(()=>document.getElementById('page-container').scrollTop);
  await cdp.send('Input.synthesizePinchGesture',{x:730,y:813,scaleFactor:2,relativeSpeed:550,gestureSourceType:'mouse'});
  await page.waitForFunction(()=>document.getElementById('pdf2html-pageno-current').textContent==='2',null,{timeout:1200});
  shown((await measure('visible-page')).c,2);
  assert(await page.evaluate(()=>document.getElementById('page-container').scrollTop)>top);
  await waitHidden();
  hidden((await measure('settled-pinch')).c);
  // Browser-level magnification (e.g. an already zoomed tab) can still
  // reach the visual viewport independently of the cancelable wheel path.
  await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:1.82});
  const browser=await measure('browser');
  assert(browser.s>1.7);
  await cdp.send('Input.synthesizeScrollGesture',{x:13,y:13,
    xDistance:-148,yDistance:-101,speed:1024,gestureSourceType:'mouse'});
  await pause(120);
  const pan=await measure('browser-pan');
  assert(Math.abs(browser.left-pan.left)+Math.abs(browser.top-pan.top)>20,'no native pan');
}
session({ observe:()=>{}, execute:check, current:()=>stage }).catch(e=>{console.error(e);process.exitCode=1;});
