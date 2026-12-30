'use strict';
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { waitFor, scratchDir, browserPath, freePort, copyExtension, copyVimium, startDaemon,
  launchWithExtensions } = require('./lib/scratch.cjs');

const HELP = `scripts/drive <file.pdf> [--in-place] [--vimium] [--size 1280x900@2] [step…]

  --in-place    read the PDF at its own file:// address through the extension,
                as in Chrome; without it, on the daemon's page
  --vimium      load Vimium too (~/repos/vimium or PDFV_VIMIUM_DIR)
  --size WxH@D  window and pixels per CSS pixel (1280x900@1)

Steps, done in the order given, any number of times:
  --page 8               go to page 8, as the page counter does
  --keys "Meta+="        press a key or chord; several: --keys "g g". Playwright's
                         names (Meta is ⌘): Enter, Escape, ArrowDown, Shift+KeyG
  --type ":zoom 2"       type text; a leading ":" opens the palette, and Enter runs it
  --click "text=Pins"    click a Playwright selector
  --wait 500             wait that many ms
  --eval "expression"    evaluate in the page and print the result
  --shot out.png         save what the window shows, once it is sharp
  --shot-now out.png     save it as it is at this moment

It waits for the visible pages to be sharp before the first step and before
each --shot, and prints one JSON object: the state after every step, results of
--eval, and any console or page error. Exit status 1: an error was logged.

Example: scripts/drive paper.pdf --in-place --page 8 --keys "Meta+=" --shot out.png`;

function fail(message) { console.error(`drive: ${message}\n\n${HELP}`); process.exit(2); }

function parse(argv) {
  const options = { steps: [], size: { width: 1280, height: 900, scale: 1 } };
  const steps = { '--page': Number, '--keys': String, '--type': String, '--click': String, '--wait': Number, '--eval': String,
    '--shot': (file) => path.resolve(file), '--shot-now': (file) => path.resolve(file) };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { console.log(HELP); process.exit(0); }
    else if (arg === '--in-place') options.inPlace = true;
    else if (arg === '--vimium') options.vimium = true;
    else if (arg === '--size') {
      const m = /^(\d+)x(\d+)(?:@([\d.]+))?$/.exec(argv[++i] || '');
      if (!m) fail('--size wants 1280x900 or 1280x900@2');
      options.size = { width: +m[1], height: +m[2], scale: +(m[3] || 1) };
    } else if (steps[arg]) {
      if (argv[i + 1] === undefined) fail(`${arg} needs a value`);
      const value = steps[arg](argv[++i]);
      if (Number.isNaN(value)) fail(`${arg} wants a number, got ${argv[i]}`);
      options.steps.push([arg.slice(2), value]);
    } else if (arg.startsWith('-')) fail(`unknown option ${arg}`);
    else if (options.pdf) fail(`one PDF at a time: ${arg}`);
    else options.pdf = path.resolve(arg);
  }
  if (!options.pdf) fail('which PDF?');
  if (!fs.existsSync(options.pdf)) fail(`no file ${options.pdf}`);
  return options;
}

// Runs in the page.
function readState() {
  const pages = [...document.querySelectorAll('.pf')];
  const box = document.getElementById('page-container')?.getBoundingClientRect();
  const onScreen = box ? pages.filter((page) => {
    const r = page.getBoundingClientRect();
    return r.bottom > box.top + 1 && r.top < box.bottom - 1;
  }) : [];
  const zoom = box && getComputedStyle(document.getElementById('page-container')).getPropertyValue('--pdf2html-zoom');
  const open = ['pdf2html-palette', 'pdf2html-finder', 'pdf2html-settings', 'pdf2html-cheatsheet'].filter((id) => document.getElementById(id));
  if (document.body?.classList.contains('sidebar-shown')) open.push('sidebar');
  // The old size or stretched pixels stand until the images of a new size are there.
  const zooming = document.getElementById('page-container')?.classList.contains('pdf2html-zoom-pending') || false;
  const toast = document.getElementById('pdf2html-toast');
  return {
    url: location.href, title: document.title, reader: pages.length > 0, pages: pages.length,
    visible: onScreen.map((page) => parseInt(page.dataset.pageNo, 16)),
    zoom: zoom ? Math.round(Number(zoom) * 1000) / 1000 : null,
    pageWidth: onScreen.length ? Math.round(onScreen[0].getBoundingClientRect().width) : null,
    zooming, sharp: !zooming && onScreen.length > 0 && onScreen.every((page) => {
      const image = page.querySelector('img.bi');
      const tiles = [...page.querySelectorAll('.pdf2html-raster-tile')];
      return tiles.length > 0 && tiles.every((tile) => tile.complete && tile.naturalWidth > 1) || image?.complete && image.naturalWidth >= Math.floor(page.getBoundingClientRect().width * devicePixelRatio);
    }),
    open, toast: toast?.classList.contains('shown') ? toast.textContent.trim() : null,
    selection: String(getSelection()).slice(0, 200) || null,
  };
}

async function main() {
  const options = parse(process.argv.slice(2));
  const { width, height, scale } = options.size;
  const tmp = scratchDir('drive');
  const report = { pdf: options.pdf, steps: [], errors: [] };
  let daemon, context;
  try {
    daemon = await startDaemon(tmp, await freePort());
    const view = { viewport: { width, height }, deviceScaleFactor: scale };
    if (options.inPlace || options.vimium) {
      const extensions = [];
      if (options.vimium) { copyVimium(path.join(tmp, 'vimium')); extensions.push(path.join(tmp, 'vimium')); }
      if (options.inPlace) { copyExtension(path.join(tmp, 'extension'), daemon.port); extensions.push(path.join(tmp, 'extension')); }
      ({ context } = await launchWithExtensions(path.join(tmp, 'profile'), extensions, view));
    } else {
      const browser = await chromium.launch({ executablePath: browserPath(), headless: !process.env.PDFV_HEADED });
      context = await browser.newContext(view);
    }
    const page = await context.newPage();
    page.on('console', (message) => { if (message.type() === 'error') report.errors.push(message.text()); });
    page.on('pageerror', (error) => report.errors.push(String(error)));
    const address = options.inPlace ? pathToFileURL(options.pdf).href
      : `${daemon.url}/read?path=${encodeURIComponent(options.pdf)}`;
    // The extension takes the tab over while it loads: that ends the first load.
    await page.goto(address, { waitUntil: 'commit' }).catch((error) => {
      if (!/ERR_ABORTED|interrupted/.test(error.message)) throw error;
    });
    // Between two documents there is nothing to read: ask again.
    const state = () => page.evaluate(readState).catch(() => null);
    const sharp = () => waitFor(async () => { const now = await state(); return now?.sharp ? now : null; }, 60000, 50);
    if (!await sharp()) throw new Error(`the reader did not come up: ${JSON.stringify(await state())}`);
    report.opened = await state();

    const command = async (text) => {
      await page.keyboard.press(':');
      await page.waitForSelector('#pdf2html-palette-input');
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
    };
    for (const [step, value] of options.steps) {
      const done = { [step]: value };
      if (step === 'page') {
        if (!(value >= 1 && value <= report.opened.pages)) throw new Error(`no page ${value}: the document has ${report.opened.pages}`);
        // The reader ignores an address that names the page it is on, or that has not changed.
        const now = await state();
        if (now?.visible.includes(value) || now?.url.endsWith(`#page=${value}`)) await command(String(value));
        else await page.evaluate((n) => { location.hash = `page=${n}`; }, value);
      }
      else if (step === 'keys') for (const key of value.split(/\s+/)) await page.keyboard.press(key);
      else if (step === 'type') {
        if (value.startsWith(':')) await command(value.slice(1));
        else await page.keyboard.type(value);
      } else if (step === 'click') await page.click(value, { timeout: 10000 });
      else if (step === 'wait') await page.waitForTimeout(value);
      else if (step === 'eval') done.result = await page.evaluate(value);
      else {
        if (step === 'shot') done.sharp = Boolean(await sharp());
        await page.screenshot({ path: value });
      }
      // A key's effect may take a few frames; two equal readings are the state,
      // unless a zoom still waits for its images.
      let last = null;
      const settled = await waitFor(async () => {
        const now = await state(), text = JSON.stringify(now), same = now && !now.zooming && text === last;
        last = text;
        return same ? now : null;
      }, 5000, 150);
      report.steps.push({ ...done, state: settled || await state() });
    }
  } catch (error) {
    report.errors.push(error.message);
    if (daemon) report.daemonLog = fs.readFileSync(daemon.logPath, 'utf8').slice(-2000);
  } finally {
    if (context) await (context.browser() || context).close();
    if (daemon) await daemon.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.errors.length ? 1 : 0);
}

main();
