'use strict';
// Reverse while exact-resolution tiles are still in the bridge.
// Exercise both directions of handoff between a trusted pinch and keyboard.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {session,pause}=require('./session.cjs');
const {pathToFileURL}=require('node:url');
let stage='opening';
async function check({page,context,docs,scratch,log}){
  const cdp=await context.newCDPSession(page);
  const file=path.join(scratch,'alternating.pdf');
  fs.writeFileSync(file,docs.find(x=>x.name==='book').pdf);
  await page.goto(pathToFileURL(file).href+'#page=384',{waitUntil:'commit'}).catch(e=>{
    if(!/ERR_ABORTED|interrupted/.test(e.message)) throw e;
  });
  await page.waitForFunction(()=>document.querySelector('#pf180[data-pdf2html-raster-state=ready] .t'));
  const key=k=>page.keyboard.press(k);
  await key(':');
  await page.locator('#pdf2html-palette-input').fill('zoom 3.24');
  await key('Enter');
  const set=async(z,settle)=>page.waitForFunction(({z,settle})=>{
    const root=document.getElementById('page-container');
    const n=+root.style.getPropertyValue('--pdf2html-zoom');
    return Math.abs(z-n)<.002 && (root.classList.contains('pdf2html-zoom-moving')!==settle) &&
      (!settle || document.querySelector('#pf180[data-pdf2html-raster-state=ready]'));
  },{z,settle},{timeout:5000});
  await set(3.24,true);
  await page.evaluate(()=>document.getElementById('page-container').scrollBy(300,390));
  await page.waitForFunction(()=>document.documentElement.dataset.readerText==='complete');
  await pause(450);
  await page.evaluate(()=>{
    const p=document.getElementById('pf180'),root=document.getElementById('page-container');
    const toggle=document.getElementById('pdf2html-toggle');
    let out=window[Symbol.for('turn')]=[];
    function tick(){
      const rect=toggle.getBoundingClientRect();
      const pictures=[...p.querySelectorAll('img.bi')].filter(i=>i.naturalWidth>1&&i.complete);
      const covered=!!p.querySelector('img[data-reader-raster]').style.background ||
        pictures.some(i=>i.getBoundingClientRect().width>0);
      const moving=root.classList.contains('pdf2html-zoom-moving');
      const target=Number(root.style.getPropertyValue('--pdf2html-zoom'));
      const drift=Math.max(Math.abs(rect.left-10),Math.abs(rect.top-10),Math.abs(rect.width-32));
      const scaled=pictures.some(i=>Math.abs(i.getBoundingClientRect().width*devicePixelRatio-i.naturalWidth)>1.1);
      out.push({drift,target,moving,covered,scaled,v:visualViewport.scale,t:performance.now()});
      requestAnimationFrame(tick);
    }
    tick();
  });
  const next=async(factor)=>cdp.send('Input.synthesizePinchGesture',{x:674,y:407,scaleFactor:factor,relativeSpeed:270,gestureSourceType:'mouse'});
  const pattern=/\/p\/384\/\d+\/tile\/\d+\/\d+\.png$/;
  let z=3.24;
  for (const test of ['pinch into minus','plus into pinch','pinch reversal']){
    stage=test;
    let unblock,start;
    const gate=new Promise(ok=>{unblock=ok});
    const begun=new Promise(ok=>{start=ok});
    let held=0;
    async function stop(r) {
      held++;start();
      await gate;
      await r.continue().catch(()=>{});
    }
    await context.route(pattern,stop);
    try {
      if(stage==='plus into pinch'){
        await key('Meta+=');
        z=+(z/.9).toFixed(3);
      }else{
        await next(1.27);
        z*=1.27;
      }
      await set(z,false);
      await Promise.race([begun,pause(2000)]);
      assert(held>0);
      if(stage==='pinch into minus'){
        await key('Meta+-');
        z=+(z*.9).toFixed(3);
      }else{
        await next(.855);
        z*=.855;
      }
      await set(z,false);
    }finally{
      unblock();
      await context.unroute(pattern,stop);
    }
    await set(z,true);
    await pause(120);
    const frames=await page.evaluate(()=>window[Symbol.for('turn')].splice(0));
    const last=frames.at(-1);
    const record={stage,held,z,actual:last.target,frames:frames.length,
      changed:[...new Set(frames.map(m=>m.target))].length,
      drift:Math.max(...frames.map(m=>m.drift)),blank:frames.filter(m=>!m.covered).length,
      stale:frames.filter(m=>m.scaled&&!m.moving).length,browser:frames.filter(m=>m.v!==1).length};
    log(record);
    console.log(JSON.stringify(record));
    assert(Math.abs(z-last.target)<.002 && record.changed>=6 && !last.moving);
    assert(!record.drift&&!record.blank&&!record.stale&&!record.browser);
  }
}
session({observe:()=>{},execute:check,current:()=>stage}).catch(e=>{console.error(e);process.exitCode=1;});
