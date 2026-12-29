#!/usr/bin/env node
// Capture the compositor, including any Chrome MIME guest, starting before
// navigation. Only the deterministic, generated corpus goes through this test.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const { session, pause } = require('./session.cjs');

const diagnostic = process.argv.includes('--diagnose');
let stage = 'start';

function observe() {
  if (window !== top || !/^(file|https?):/.test(location.protocol)) return;
  const states = window[Symbol.for('opening')] = [];
  let prev;
  function tick() {
    const html = document.documentElement, body = document.body;
    const frame = document.querySelector('.pf'), box = frame?.getBoundingClientRect();
    const state = [
      html && getComputedStyle(html).backgroundColor, body && getComputedStyle(body).backgroundColor,
      !!document.querySelector('embed,object'), !!document.getElementById('pdfv-opening'),
      frame?.dataset.pdf2htmlRasterState, Math.round(box?.width), Math.round(box?.x),
      body?.classList.contains('pdf2html-dark-pages'), document.visibilityState,
    ];
    const hash = JSON.stringify(state);
    if (hash!==prev) states.push([Math.round(performance.now()),...state]);
    prev = hash;
    if (states.length < 120 && performance.now()<8000) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

async function sample(data) {
  const pic = new Image();
  pic.src = 'data:image/png;base64,' + data;
  await pic.decode();
  const canvas = document.createElement('canvas');
  const w = canvas.width = pic.naturalWidth, h = canvas.height = pic.naturalHeight;
  const c = canvas.getContext('2d');
  c.drawImage(pic,0,0);
  const a = c.getImageData(0,0,w,h).data;
  const colors = [];
  // Sample broad interior strips away from the center status and margins.
  for (const [x1,x2] of [[.01,.04],[.28,.72],[.96,.99]]) {
    const bins = [];
    for (let y=Math.floor(.11*h);y<.88*h;++y) {
      if (y>.43*h && y<.57*h) continue;
      for (let x=Math.floor(x1*w);x<x2*w;++x) {
        const i=4*(x+y*w);
        bins.push(Math.round((a[i]+2*a[i+1]+a[i+2])/4));
      }
    }
    bins.sort((a,b)=>a-b);
    colors.push(bins[Math.floor(.8*bins.length)]);
  }
  return colors;
}

async function verify({page,context,scratch,docs,publicOrigin,signedOrigin,log}) {
  const cdp = await context.newCDPSession(page);
  const viewer = context.serviceWorkers().find(w=>w.url().endsWith('/background.js'));
  assert(viewer);
  const captures = [];
  cdp.on('Page.screencastFrame', ({sessionId,data,metadata})=>{
    cdp.send('Page.screencastFrameAck',{sessionId}).catch(()=>{});
    captures.push({data, time:metadata.timestamp*1000});
  });
  let serial = 0;
  async function run(route, docName, dark, slow, reduced=false, colorScheme='dark') {
    stage = [route,docName,dark?'dark':'light',slow?'delayed':'fast',reduced?'still':'motion',colorScheme+'-os'].join('-');
    const doc = docs.find(d=>d.name===docName);
    await page.goto('about:blank');
    await page.emulateMedia({colorScheme,reducedMotion:reduced?'reduce':'no-preference'});
    await viewer.evaluate(value=>chrome.storage.local.set({'pdf2html-dark-pages':value}),dark?'1':'0');
    const origin = route==='public' ? publicOrigin : signedOrigin;
    const file = path.join(scratch,'open-'+(++serial)+'.pdf');
    fs.writeFileSync(file,doc.pdf);
    const url = route==='local'? pathToFileURL(file).href : origin.url+'/'+serial+'/'+docName+'.pdf';
    const delays = {source:0,raster:0};
    const matcher = /\/(?:extension\/(?:stream|locate)|p\/1\/\d+\.png)$/;
    async function stall(request) {
      const png = request.request().url().endsWith('.png');
      delays[png?'raster':'source']++;
      // A warm locate can carry the entire first image inline. Hold the
      // source itself for the full observation window in either case.
      await pause(png ? 300 : 960);
      await request.continue().catch(()=>{});
    }
    if (slow) await context.route(matcher,stall);
    captures.length=0;
    await cdp.send('Page.startScreencast',{format:'png',maxWidth:540,maxHeight:351,everyNthFrame:1});
    await page.goto(url,{waitUntil:'commit'}).catch(e=>{if (!/interrupted|ERR_ABORTED/.test(e.message)) throw e;});
    await page.waitForFunction(dark=>document.querySelector('#pf1[data-pdf2html-raster-state=ready] .t') &&
        document.querySelector('#pf1 img.bi').naturalWidth>1 &&
        document.body.classList.contains('pdf2html-dark-pages')===dark,dark);
    await pause(165);
    await cdp.send('Page.stopScreencast');
    if (slow) await context.unroute(matcher,stall);
    const {epoch,states} = await page.evaluate(()=>({epoch:performance.timeOrigin,states:window[Symbol.for('opening')]}));
    const frames = [];
    for(const {time,data} of captures) {
      if (process.env.PDFV_FILMSTRIP) fs.writeFileSync(path.join(process.env.PDFV_FILMSTRIP,
        stage+'-'+String(frames.length).padStart(3,'0')+'.png'),Buffer.from(data,'base64'));
      frames.push([Math.round(time-epoch),...await page.evaluate(sample,data)]);
    }
    const distinct = frames.filter((f,i)=>!i || f.slice(1).join()!==frames[i-1].slice(1).join());
    // The previous tab and the browser's own blank navigation canvas
    // precede the first charcoal frame. Keep them in the raw record.
    const charcoal=([,left,,right])=>Math.abs(left-40)<=2 && Math.abs(right-40)<=2;
    const start=frames.findIndex(charcoal);
    const live=frames.slice(start);
    const paper=live.findIndex(([, ,center])=>dark ? center<35 : center>235);
    log({stage,delays,states,frames,start,paper});
    console.log(stage,JSON.stringify(delays),frames.length,JSON.stringify(distinct));
    if (diagnostic) console.log('stages',JSON.stringify(states));
    assert(frames.length>=2,'no frames');
    if (!diagnostic) {
      assert(start>=0 && live.every(charcoal),'the charcoal surround flashed');
      assert(paper>=0 && live.slice(paper).every(([, ,center])=>dark ? center<95 : center>210),
        'the paper changed color during the handoff');
      assert(!await page.locator('#pdfv-opening').count(),'status remained over the PDF');
      if (slow) {
        // The raster may come inline with the source and make no request.
        assert(delays.source,'missing response delay');
        assert(live.at(-1)[0]-live[paper][0]>700,'paper missing during loading');
      }
    }
  }
  await run('public','report',false,true);
  await run('local','report',false,true);
  await run('signed','book',false,false);
  await run('local','slides',false,false);
  await run('signed','report',true,true,true);
  await run('local','book',true,false);
  await run('local','journal',false,true,true,'light');
  await run('public','slides',false,true,false,'light');
  await run('signed','report',true,true,false,'light');
  await run('local','report',true,false,true,'light');
}
session({ observe, execute:verify, current:()=>stage })
  .catch(e=>{console.error(e);process.exitCode=1;});
