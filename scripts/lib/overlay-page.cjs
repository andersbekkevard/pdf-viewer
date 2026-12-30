'use strict';
// The whole overlay on a made-up document in a headless browser, with the
// daemon's answers in the test's hands: for scripts/tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { REPO, waitFor } = require('./scratch.cjs');
const { runPageTests } = require('./asset-page.cjs');

const HASH = 'feedface01';
const BASE_CSS = /BASE_CSS = """([\s\S]*?)"""/.exec(fs.readFileSync(path.join(REPO, 'daemon/markup.py'), 'utf8'))[1];

const drawLines = (lines = []) => lines.map(([text, top, style = '']) => `<div class="t" style="left:60px;top:${top}px;font-size:14px;${style}">${text}<br></div>`).join('');

// lines: {page: [[text, top, style], …]}. outline: [[title, page, y], …]. scans: pages without text.
// late: {page: arrives}: pages whose lines come after the page itself, once arrives() has resolved; when it throws, the daemon answers with an error.
function shell({ pages = 40, width = 600, height = 800, lines = {}, late = {}, outline = [], scans = [], embedded = false }) {
    const frames = Array.from({ length: pages }, (_, i) => i + 1).map((n) => `<div id="pf${n.toString(16)}" class="pf" data-page-no="${n.toString(16)}" ${scans.includes(n) ? ' data-reader-ocr="pending"' : ''}${late[n] ? ' data-reader-pending' : ''} style="width:${width}px;height:${height}px"><div class="pc">`
        + `<img class="bi" alt="" data-reader-raster="/r/${HASH}/p/${n}/" data-reader-max-width="6000" data-reader-page-size="${width} ${height}">`
        + (late[n] ? '' : drawLines(lines[n])) + '</div></div>');
    const rows = outline.map(([title, page, y = 0]) => `<li><a class="l" href="#pf${page.toString(16)}" data-reader-dest='[${page},"XYZ",0,${y},null]'>${title}</a></li>`);
    return `<!DOCTYPE html><html data-pdf2html-representation="raster-v1" data-reader-text="${Object.keys(late).length ? 'loading' : 'complete'}" data-reader-text-src="/r/${HASH}/text/" data-reader-text-range="1"><head><meta charset="utf-8"><title>Made up</title>
        <meta name="pdf2html-hash" content="${HASH}"><link rel="icon" href="data:,"><style>${BASE_CSS}</style><link rel="stylesheet" href="/_assets/overlay.css">
        ${embedded ? '' : '<script id="pdf2html-overlay-js" type="module" src="/_assets/overlay.js"></script>'}</head>
        <body><div id="sidebar"><div id="outline"><ul>${rows.join('')}</ul></div></div><div id="page-container">${frames.join('')}</div></body></html>`;
}

// Opens the document and returns what the tests do to it. `library` is what
// /library answers: rows, or a function (route) that answers itself. `embedded`:
// what the extension's transport knows, for a PDF at its own address.
async function openOverlay(page, origin, { library = [], embedded = null, address = `/r/${HASH}/made-up`, prefs = {}, ...document } = {}) {
    const url = origin + address;
    await page.addInitScript((kept) => { for (const [key, value] of Object.entries(kept)) if (localStorage.getItem(key) === null) localStorage.setItem(key, value); }, prefs);
    await page.route((asked) => asked.href === url, (route) => route.fulfill({ contentType: 'text/html', body: shell({ ...document, embedded }) }));
    await page.route('**/library?*', (route) => typeof library === 'function' ? library(route) : route.fulfill({ json: library }));
    await page.route('**/text/*.json', async (route) => {
        const n = 1 + Number(/(\d+)\.json$/.exec(route.request().url())[1]);
        try { await document.late[n](); } catch { return route.fulfill({ status: 503 }); }
        return route.fulfill({ json: { first: n, pages: [drawLines(document.lines?.[n])] } });
    });
    await page.goto(url);
    if (embedded) await page.evaluate(async (known) => {
        const { mountOverlay } = await import('/_assets/overlay.js');
        const { connect } = await import('/_assets/overlay-daemon.js');
        window.left = [];
        connect({ fetch: (path, init) => window.fetch(path, init), storage: localStorage, query: new URLSearchParams(), location, history,
            image: async (path) => path, release() {}, leave: (to) => window.left.push(to), ...known });
        mountOverlay();
    }, embedded);
    await page.waitForSelector('#pdf2html-pageno-current', { state: 'attached' });
    await page.waitForSelector('.pf[data-pdf2html-raster-state="ready"]');

    const evaluate = page.evaluate.bind(page);
    const press = async (...keys) => { for (const key of keys) await page.keyboard.press(key); };
    // Two frames: every list and scroll that a key starts has been drawn.
    const drawn = () => evaluate(async () => { for (let i = 0; i < 2; i++) await new Promise((done) => requestAnimationFrame(done)); });
    // Waits for `read` to give `expected`; says what it gave when it never does.
    async function becomes(read, expected, message) {
        let value;
        const same = async () => { value = await read(); try { assert.deepEqual(value, expected); return true; } catch { return false; } };
        if (!await waitFor(same, 2500, 20)) assert.deepEqual(value, expected, message);
        await drawn();
    }
    return {
        page, press, drawn, becomes,
        async palette(text, ...keys) { await press(':'); await page.keyboard.type(text); await drawn(); await press(...keys); },
        async quick(key, text = '') { await press('Meta+' + key); await page.waitForSelector('#pdf2html-finder-input'); await page.keyboard.type(text); await drawn(); },
        // The page that starts nearest the top of the screen.
        at: () => evaluate(() => { const tops = Array.from(document.querySelectorAll('.pf'), (pf) => Math.abs(pf.getBoundingClientRect().top)); return 1 + tops.indexOf(Math.min(...tops)); }),
        top: () => evaluate(() => document.getElementById('page-container').scrollTop),
        scroll: async (top) => { await evaluate((y) => { document.getElementById('page-container').scrollTop = y; }, top); await drawn(); },
        toast: () => evaluate(() => { const toast = document.getElementById('pdf2html-toast'); return toast?.classList.contains('shown') ? toast.textContent : ''; }),
        shows: (id) => evaluate((name) => !!document.getElementById('pdf2html-' + name), id),
        selected: () => evaluate(() => String(getSelection())),
        rows: () => page.locator('.pdf2html-finder-row .primary').allInnerTexts(),
        active: () => evaluate(() => document.querySelector('.pdf2html-finder-row.active .primary')?.textContent),
        matches: () => page.locator('.pdf2html-palette-match .name').allInnerTexts(),
    };
}

// The page images, as drawings of the size asked for.
function answer(pathname) {
    const image = /^\/r\/\w+\/p\/\d+\/(\d+)\.png$/.exec(pathname);
    if (image) return { type: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${image[1]}" height="${2 * image[1]}"/>` };
}

module.exports = { HASH, drawLines, openOverlay, runOverlayTests: (tests) => runPageTests(tests, answer)
    .catch((error) => { console.error(error); process.exitCode = 1; }) };
