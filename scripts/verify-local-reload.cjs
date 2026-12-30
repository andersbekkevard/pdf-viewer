// A local PDF that changes on disk while a tab shows it: an unfinished save
// leaves the tab alone, a finished one reloads it with the reading state kept,
// `:livereload off` holds it, and saving a version that is gone says so.
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { sleep, patient, waitFor, scratchDir, browserPath, freePort, startDaemon } = require('./lib/scratch.cjs');

const FIXTURES = `
import sys
from reportlab.pdfgen.canvas import Canvas
for pages in (5, 4, 3, 2):
    c = Canvas(f"{sys.argv[1]}/{pages}.pdf")
    for i in range(pages):
        c.drawString(50, 700, f"Page {i + 1} of {pages}")
        c.showPage()
    c.save()
`;
let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' — ' + detail}`);
}

async function main() {
  const dir = scratchDir('local-reload');
  let daemon, browser;
  try {
    execFileSync('uv', ['run', '--no-project', '--with', 'reportlab', 'python', '-c', FIXTURES, dir]);
    daemon = await startDaemon(dir, await freePort());
    browser = await chromium.launch({ executablePath: browserPath() });
    const context = await browser.newContext();
    const page = await context.newPage();
    // Frames as late as on a busy machine: what is saved right after a jump
    // is the page on screen, whether or not a frame has told the overlay.
    await page.addInitScript(() => {
      const frame = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (run) => frame(() => setTimeout(() => run(performance.now()), 300));
      navigator.clipboard.writeText = async (text) => { window.copied = text; };
    });
    const errors = [];
    let polls = 0;
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('request', (request) => { if (request.url().includes('/local-file/check')) polls++; });
    const file = path.join(dir, 'live.pdf');
    const save = (pages) => {
      fs.copyFileSync(path.join(dir, `${pages}.pdf`), file + '.new');
      fs.renameSync(file + '.new', file);
    };
    const hash = () => page.url().match(/\/r\/([a-f0-9]+)/)[1];
    const booted = () => page.waitForSelector('#pdf2html-pageno-current', { state: 'attached' });
    const reloaded = (from) => waitFor(async () => hash() !== from, 60000).then((ok) => ok && booted());
    const afterPolls = async (count) => {
      const from = polls;
      if (!await waitFor(async () => polls >= from + count, 60000)) throw new Error('the tab stopped asking about the file');
    };
    const command = async (text) => {
      await page.keyboard.press(':');
      await page.locator('#pdf2html-palette-input').fill(text);
      await page.keyboard.press('Enter');
    };
    const state = async (key) => (await (await fetch(`${daemon.url}/entry/${hash()}/state`)).json())[key]?.value;

    save(4);
    await page.goto(`${daemon.url}/read?path=${encodeURIComponent(file)}`);
    await booted();
    const first = hash();
    await command('page 3');
    await command('yank ref');
    const reference = await page.waitForFunction(() => window.copied).then((copied) => copied.jsonValue());
    check('a reference copied right after a jump names the page on screen', /p\. 3$/.test(reference), reference);
    await command('page 1');
    await command('page 3');
    await command('mark a');
    await command('pin');
    await waitFor(async () => await state('marks') && await state('pins'), 30000);

    fs.writeFileSync(file, '%PDF-1.7\n');
    await afterPolls(3);
    check('an unfinished save leaves the tab as it was', hash() === first, page.url());

    // Saved a moment before the file changes: still on its way to the daemon.
    await command('mark b');
    save(2);
    await reloaded(first);
    const second = hash();
    const kept = await waitFor(async () => (await state('position'))?.page === 2, 30000);
    const marks = await state('marks'), pins = await state('pins');
    check('a finished save reloads the tab; position, mark and pin move to the last page left',
      second !== first && kept && marks?.a?.page === 2 && marks?.b?.page === 2 && pins?.[0]?.page === 2,
      JSON.stringify({ first, second, position: await state('position'), marks, pins }));

    await command('livereload off');
    save(3);
    const before = polls;
    await sleep(2500);
    check(':livereload off keeps the version on screen and asks nothing', hash() === second && polls <= before + 1,
      JSON.stringify({ hash: hash(), polls: polls - before }));

    // Another tab opens the new version, and the daemon drops the old one.
    await fetch(`${daemon.url}/read?path=${encodeURIComponent(file)}`);
    await page.keyboard.press('Meta+s');
    const told = await page.waitForFunction(() => /no longer stored/.test(document.body.innerText), null, { timeout: patient(15000) })
      .catch(() => null);
    check('Command-S for a version that is gone says so and keeps the reader',
      Boolean(told) && hash() === second && await page.locator('.pf').count() === 2, page.url());

    await command('livereload on');
    check(':livereload on follows the file again', Boolean(await reloaded(second)), page.url());

    // Two tabs of the file, the other one read last.
    const other = await context.newPage();
    const place = (tab) => tab.evaluate(() => document.getElementById('pdf2html-pageno-current').textContent
      + ' at ' + Math.round(document.getElementById('page-container').scrollTop));
    await command('page 3');
    await page.evaluate(() => document.getElementById('page-container').scrollBy(0, 137));
    await waitFor(async () => (await state('position'))?.anchor?.y > 0.1, 30000);
    await other.goto(page.url());
    await other.waitForSelector('#pdf2html-pageno-current', { state: 'attached' });
    await other.keyboard.press('Home');
    await waitFor(async () => (await state('position'))?.page === 1, 30000);
    const third = hash(), placed = [await place(page), await place(other)];
    save(5);
    await reloaded(third);
    await waitFor(async () => !other.url().includes(third), 60000);
    await other.waitForSelector('#pdf2html-pageno-current', { state: 'attached' });
    const after = await waitFor(async () => {
      const now = [await place(page), await place(other)];
      return now.join() === placed.join() && now;
    }, 5000) || [await place(page), await place(other)];
    check('two tabs of a file that changes each stay at their own place; the last one read stays the shared one',
      after.join() === placed.join() && /^3 at /.test(after[0]) && (await state('position')).page === 1,
      JSON.stringify({ before: placed, after, shared: await state('position') }));
    await other.close();

    await page.close();
    const closed = polls;
    await sleep(1500);
    check('a closed tab asks nothing more', polls === closed, `${polls - closed} polls`);
    check('no page errors', errors.length === 0, errors.join('\n'));
  } finally {
    await browser?.close();
    await daemon?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failed ? `FAIL ${failed}` : 'PASS all');
  process.exitCode = failed ? 1 : 0;
}
main().catch((error) => { console.error('FAIL harness —', error); process.exitCode = 1; });
