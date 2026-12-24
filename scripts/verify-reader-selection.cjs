'use strict';
// Uses real CDP-backed mouse input, never fabricated selection events for drags.
module.exports = async function(page, base, record) {
  const fs = require('fs'), os = require('os'), path = require('path');
  const {execFileSync} = require('child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfv-selection-'));
  try {
    const pdf = path.join(tmp, 'fixture.pdf');
    execFileSync('uv', ['run','--quiet','--no-project','--with','reportlab','python',path.join(__dirname,'lib/text-selection-fixture.py'),pdf]);
    await page.goto(base + '/read?path=' + encodeURIComponent(pdf));
    await page.waitForSelector('#pf1 .t');
    await page.waitForTimeout(500);
    await page.evaluate(() => { localStorage.setItem('pdf2html-zoom','1'); });
    await page.reload(); await page.waitForSelector('#pf1 .t'); await page.waitForTimeout(500);
    for (const n of [1,2]) {
      await page.evaluate(n => { const pf = document.getElementById('pf'+n); const root=document.getElementById('page-container'); root.scrollTop += pf.getBoundingClientRect().top-root.getBoundingClientRect().top-8; }, n);
      await page.waitForTimeout(400);
      const boxes = await page.evaluate(n => {
        const pf=document.getElementById('pf'+n), lines=[...pf.querySelectorAll('.t')];
        const line=lines.find(l=>l.textContent.startsWith('C1R4'));
        const b=line.getBoundingClientRect(), p=pf.getBoundingClientRect();
        return {x:b.x,y:b.y,w:b.width,h:b.height,px:p.x,py:p.y,pw:p.width};
      },n);
      for (const [label,x,y] of [
        ['right whitespace',boxes.x+boxes.w+15,boxes.y+boxes.h/2],
        ['left margin',boxes.px+25,boxes.y+boxes.h/2],
        ['paragraph gap',boxes.x+boxes.w-5,boxes.y+boxes.h+8],
        ['below last line',boxes.x+30,boxes.py+730],
      ]) {
        await page.evaluate(()=>getSelection().removeAllRanges());
        await page.mouse.move(boxes.x+20,boxes.y+boxes.h/2); await page.mouse.down();
        await page.mouse.move(boxes.x+45,boxes.y+boxes.h/2,{steps:3}); await page.mouse.move(x,y,{steps:12}); await page.waitForTimeout(60);
        const selected = await page.evaluate(()=>getSelection().toString());
        await page.mouse.up();
        record(`reader ${n===1?'single':'two'} column drag into ${label} stays local`,
          selected.length > 0 && !selected.includes('C1R1') && (label==='below last line'||!selected.includes('C2R')),JSON.stringify(selected));
      }
    }
    await page.evaluate(()=>{document.getElementById('pf1').scrollIntoView();getSelection().removeAllRanges();});
    await page.waitForTimeout(400);
    const b=await page.locator('#pf1 .t').filter({hasText:'C1R4'}).boundingBox();
    await page.mouse.click(b.x+8,b.y+b.height/2,{clickCount:2});
    record('reader double-click selects a word', (await page.evaluate(()=>getSelection().toString())).trim()==='C1R4');
    // A quick tap releases before Chromium reports the selection.
    const tapped = await page.evaluate(() => document.getElementById('page-container').scrollTop);
    const low = await page.locator('#pf1 .t').filter({hasText:'Footnote at'}).boundingBox();
    for (const clickCount of [1, 2]) { await page.mouse.move(low.x+8, low.y+low.height/2); await page.mouse.down({clickCount}); await page.waitForTimeout(5); await page.mouse.up({clickCount}); await page.waitForTimeout(120); }
    await page.waitForTimeout(400);
    const tap = await page.evaluate(() => [getSelection().toString().trim(), document.getElementById('page-container').scrollTop]);
    record('reader double tap selects the word and leaves the page where it is', tap[0]==='Footnote' && Math.abs(tap[1]-tapped)<2, JSON.stringify([tap, tapped, low.y]));
    await page.evaluate(()=>{document.getElementById('pf1').scrollIntoView();getSelection().removeAllRanges();});
    await page.waitForTimeout(400);
    await page.mouse.click(b.x+8,b.y+b.height/2,{clickCount:3});
    const intended = await page.locator('#pf1 .t').filter({hasText:'C1R4'}).textContent();
    record('reader triple-click selects exactly one line',
      (await page.evaluate(()=>getSelection().toString())).trim() === intended.trim());
    for (const sidebar of [false, true]) {
      await page.evaluate(on => document.body.classList.toggle('sidebar-shown', on), sidebar);
      await page.waitForTimeout(400);
      const line = await page.locator('#pf1 .t').filter({hasText:'C1R4'}).boundingBox();
      const y = line.y + line.height / 2, text = () => page.evaluate(() => getSelection().toString().trim());
      await page.mouse.click(line.x + 8, y, {clickCount: 2});
      await page.keyboard.down('Shift');
      await page.mouse.click(line.x + line.width - 1, y);
      await page.keyboard.up('Shift');
      const extended = await text();
      await page.mouse.click(line.x + 8, y, {button: 'right'});
      const kept = await text();
      record('reader Shift-click extends a selection and a right-click keeps it, sidebar ' + (sidebar ? 'open' : 'closed'),
        extended.length > 4 && intended.startsWith(extended) && kept === extended, JSON.stringify([extended, kept]));
    }
    const open = await page.evaluate(() => getSelection().toString().trim());
    await page.evaluate(() => document.body.classList.remove('sidebar-shown'));
    await page.waitForTimeout(400);
    const closed = await page.evaluate(() => getSelection().toString().trim());
    record('reader closing the sidebar keeps the selection', open.length > 4 && closed === open, JSON.stringify([open, closed]));
    await page.evaluate(() => getSelection().removeAllRanges());
    const spanning = await page.evaluate(()=>{
      const a=[...document.querySelectorAll('#pf1 .t')].at(-1);
      const b=document.querySelector('#pf2 .t');
      const first=document.createTreeWalker(a,NodeFilter.SHOW_TEXT).nextNode();
      const last=document.createTreeWalker(b,NodeFilter.SHOW_TEXT).nextNode();
      getSelection().setBaseAndExtent(first,0,last,last.length);
      return {text:getSelection().toString(),a:a.textContent,b:b.textContent};
    });
    record('reader page-spanning selection has each boundary line once and a line break',
      spanning.text.split(spanning.a).length===2 && spanning.text.split(spanning.b).length===2 &&
      spanning.text.includes('\n'), JSON.stringify(spanning.text));
    await page.keyboard.press('ControlOrMeta+c');
    const copied=await page.evaluate(()=>navigator.clipboard.readText());
    record('reader page-spanning native copy equals the selected text',copied===spanning.text);
    record('reader native copy carries the words only, not the see-through text layer',
      (await page.evaluate(async ()=>(await navigator.clipboard.read()).flatMap(i=>i.types))).join()==='text/plain');
    const hyphen=await page.evaluate(()=>{
      const lines=[...document.querySelectorAll('#pf4 .t')];
      const a=lines.find(l=>l.textContent==='hyphen-'), b=lines.find(l=>l.textContent==='ated unchanged');
      const first=a.firstChild,last=b.firstChild;
      getSelection().setBaseAndExtent(first,0,last,last.length);
      return getSelection().toString();
    });
    record('reader preserves PDFium line-end hyphen on selection/copy', /hyphen-\n+ated unchanged/.test(hyphen),JSON.stringify(hyphen));
    await page.keyboard.press('ControlOrMeta+c');
    record('reader native copy preserves the line-end hyphen',
      (await page.evaluate(()=>navigator.clipboard.readText()))===hyphen);
    const rtl=await page.evaluate(()=>{
      const pc=document.querySelector('#pf5 .pc');
      getSelection().selectAllChildren(pc);
      return {text:getSelection().toString(),lines:[...pc.querySelectorAll('.t')].map(l=>l.textContent).join('\n'),
        rtl:pc.querySelectorAll('.t[dir="rtl"]').length};
    });
    record('reader RTL selection preserves extracted line order',rtl.rtl===2 &&
      rtl.text.replace(/\s+/g,' ').trim()===rtl.lines.replace(/\s+/g,' ').trim());
    await page.keyboard.press('ControlOrMeta+c');
    record('reader native RTL copy preserves selected text',
      (await page.evaluate(()=>navigator.clipboard.readText()))===rtl.text);
    // Slanted text (page 6): the watermark is last in the document's order
    // and lies over the lines; the chart's labels are at 90 and 45 degrees.
    await page.evaluate(()=>{ const pf=document.getElementById('pf6'), root=document.getElementById('page-container'); root.scrollTop += pf.getBoundingClientRect().top-root.getBoundingClientRect().top-8; });
    await page.waitForTimeout(400);
    const dragOn = async (from, to) => {
      const at = await page.evaluate(() => { const r=document.getElementById('pf6').getBoundingClientRect(); return {x:r.x,y:r.y,z:r.width/600}; });
      const px = ([x,y]) => [at.x+x*at.z, at.y+y*at.z];
      await page.evaluate(()=>getSelection().removeAllRanges());
      await page.mouse.move(...px(from)); await page.mouse.down();
      await page.mouse.move(...px([(from[0]*4+to[0])/5,(from[1]*4+to[1])/5]),{steps:3});
      await page.mouse.move(...px(to),{steps:8}); await page.waitForTimeout(60); await page.mouse.up();
      return page.evaluate(()=>getSelection().toString());
    };
    const texts = await page.evaluate(()=>[...document.querySelectorAll('#pf6 .t')].map(l=>l.textContent));
    record('reader slanted labels are one line each', ['Accuracy in percent','First method','Second method','Third method','DRAFT'].every(t=>texts.includes(t)), JSON.stringify(texts.slice(-6)));
    // Line n of the page has its middle at 56 + 20(n-1).
    for (const [label, from, to, first, last] of [
      ['over a watermark', [80,176], [230,216], 'S07', 'S09'],
      ['over a watermark, from right to left', [230,216], [80,176], 'S07', 'S09'],
      ['into the gap between lines over a watermark', [80,176], [230,206], 'S07', 'S08'],
      ['into the margin beside a watermark', [80,176], [500,216], 'S07', 'S09'],
    ]) {
      const got = await dragOn(from, to), lines = got.split('\n').filter(Boolean);
      const wanted = Number(last.slice(1))-Number(first.slice(1))+1;
      record('reader drag '+label+' takes the lines passed', lines.length===wanted && lines.at(-1).startsWith(last) && !got.includes('DRAFT'), JSON.stringify(got));
    }
    const up = await dragOn([120,597],[250,540]);
    record('reader drag from a caption into the chart takes no lines above it', up.length>0 && !/S\d\d/.test(up), JSON.stringify(up));
    const slope = await dragOn([184,536],[214,566]);
    record('reader drag along a slanted label marks that label', slope.length>5 && 'First method'.includes(slope), JSON.stringify(slope));
    // S13 is short: beside its end the line above is nearer to the pointer.
    const short = await dragOn([80,276],[180,296]);
    record('reader drag released right of a short last line keeps that line', /S13 short line\.$/.test(short.trim()), JSON.stringify(short));
    // A long page break: released in the gap under page 7, in its second column.
    await page.evaluate(()=>{ const root=document.getElementById('page-container'); root.scrollTop += document.getElementById('pf7').getBoundingClientRect().bottom-root.getBoundingClientRect().top-500; });
    await page.waitForTimeout(400);
    const seven = await page.evaluate(() => { const r=document.getElementById('pf7').getBoundingClientRect(), n=document.getElementById('pf8').getBoundingClientRect(); return {x:r.x, y:r.y, z:r.width/600, gap:(r.bottom+n.top)/2}; });
    await page.evaluate(()=>getSelection().removeAllRanges());
    await page.mouse.move(seven.x+325*seven.z, seven.y+716*seven.z); await page.mouse.down();
    await page.mouse.move(seven.x+360*seven.z, seven.y+716*seven.z, {steps:3}); await page.mouse.move(seven.x+400*seven.z, seven.gap, {steps:6});
    await page.waitForTimeout(60); await page.mouse.up();
    const under = await page.evaluate(()=>getSelection().toString());
    record('reader drag released in the gap under a page stays on that page', under.length>0 && !under.includes('N8'), JSON.stringify(under));
    await page.evaluate(()=>{ const pf=document.getElementById('pf6'), root=document.getElementById('page-container'); root.scrollTop += pf.getBoundingClientRect().top-root.getBoundingClientRect().top-8; });
    await page.waitForTimeout(400);
    // A click beside a short line, with a hand that moves a pixel, marks nothing.
    const still = await dragOn([180,296],[181,296]);
    record('reader click beside a short line marks nothing', still==='', JSON.stringify(still));
    const back = await dragOn([180,296],[80,276]);
    record('reader drag that starts beside a short line begins at its end', /S13 short line\.$/.test(back.trim()) && back.startsWith(' line of'), JSON.stringify(back));
    // Dragging text that is already selected ends without a mouseup.
    await dragOn([80,276],[230,276]);
    const hold = await page.evaluate(() => { const r=document.getElementById('pf6').getBoundingClientRect(); return {x:r.x,y:r.y,z:r.width/600}; });
    await page.mouse.move(hold.x+150*hold.z, hold.y+276*hold.z); await page.mouse.down();
    await page.mouse.move(hold.x+200*hold.z, hold.y+320*hold.z, {steps:5}); await page.mouse.up();
    await page.mouse.move(hold.x+210*hold.z, hold.y+330*hold.z);
    record('reader drag of selected text leaves no selecting state', !(await page.evaluate(()=>/pointer-selecting|selecting-level/.test(document.body.className))));
    // Page 9 is a table printed sideways: its rows run up the page.
    await page.evaluate(()=>{ const root=document.getElementById('page-container'); getSelection().removeAllRanges(); root.scrollTop += document.getElementById('pf9').getBoundingClientRect().top-root.getBoundingClientRect().top-8; });
    await page.waitForTimeout(400);
    const nine = await page.evaluate(() => { const r=document.getElementById('pf9').getBoundingClientRect(); return {x:r.x,y:r.y,z:r.width/600}; });
    await page.mouse.move(nine.x+110*nine.z, nine.y+740*nine.z); await page.mouse.down();
    await page.mouse.move(nine.x+130*nine.z, nine.y+700*nine.z, {steps:4}); await page.mouse.move(nine.x+195*nine.z, nine.y+600*nine.z, {steps:8});
    await page.waitForTimeout(60); await page.mouse.up();
    const sideways = await page.evaluate(()=>getSelection().toString());
    record('reader drag from the margin into a sideways table marks its rows', sideways.split('\n').filter(Boolean).length>=3 && sideways.includes('side row'), JSON.stringify(sideways));
    await page.evaluate(()=>{ const pf=document.getElementById('pf6'), root=document.getElementById('page-container'); root.scrollTop += pf.getBoundingClientRect().top-root.getBoundingClientRect().top-8; });
    await page.waitForTimeout(400);
    const beside = await dragOn([184,536],[235,560]);
    record('reader drag along a slanted label that ends beside it stays on it', beside.length>5 && 'First method'.includes(beside), JSON.stringify(beside));
    const axis = await dragOn([97,510],[125,440]);
    record('reader drag up an axis label that ends beside it stays on it', axis.length>5 && 'Accuracy in percent'.includes(axis), JSON.stringify(axis));
    await page.evaluate(()=>{getSelection().removeAllRanges();window.find('C1R2');});
    await page.waitForTimeout(300);
    await page.evaluate(()=>{document.getElementById('page-container').scrollTop+=800;});
    await page.waitForTimeout(400);
    const before=await page.evaluate(()=>document.getElementById('page-container').scrollTop);
    await page.keyboard.press('Enter');
    // Chromium may dispatch selectionchange again with identical native-find endpoints.
    await page.evaluate(()=>document.dispatchEvent(new Event('selectionchange')));
    await page.waitForTimeout(500);
    const after=await page.evaluate(()=>document.getElementById('page-container').scrollTop);
    record('stale native-find selection does not follow on Enter/selectionchange',Math.abs(before-after)<2,`${before} -> ${after}`);
  } finally {fs.rmSync(tmp,{recursive:true,force:true});}
};
