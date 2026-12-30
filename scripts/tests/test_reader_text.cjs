'use strict';
// Hold the initial requests through two distant jumps. Visible text can
// use one extra request, leaving room for a page image throughout.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openOverlay, runOverlayTests } = require('../lib/overlay-page.cjs');
const flush = () => new Promise(resolve => setImmediate(resolve));

async function check(createReaderText, warm, lost) {
    const warnings = [];
    const document = new EventTarget();
    const attrs = { 'data-reader-text': 'loading', 'data-reader-text-src': '/text/', 'data-reader-text-range': '1' };
    document.documentElement = {
        getAttribute: key => attrs[key],
        setAttribute: (key, value) => { attrs[key] = value; },
    };
    const pages = Array.from({ length: 12 }, (_, i) => ({
        number: i + 1, pending: true,
        querySelector: () => ({ complete: true, naturalWidth: 200, getBoundingClientRect: () => (
            { width: 100, top: 0, bottom: 100 }) }),
        removeAttribute() { this.pending = false; },
        insertAdjacentHTML(position, body) { this.body = body; },
    }));
    let visible = 1;
    let reads = 0;
    const container = new EventTarget();
    const requests = new Map();
    const loader = createReaderText({
        document, window: Object.assign(new EventTarget(), { devicePixelRatio: 2, innerHeight: 600,
            console: { warn: text => warnings.push(text) } }),
        daemon: { embedded: true, warm }, navigation: { page: () => visible },
        documentModel: {
            pages: () => pages, page: n => pages[n - 1], pageNumber: p => p.number,
            pageContent: p => p, isTextPending: p => p.pending,
            container: () => container,
            visiblePages: () => { reads++; return [pages[visible - 1]]; },
        },
        fetch: url => {
            const n = Number(url.match(/^\/text\/(\d+)\.json$/)[1]) + 1;
            assert(!requests.has(n), 'duplicate in-flight range');
            return new Promise(resolve => requests.set(n, resolve));
        },
    });
    async function finish(n) {
        const respond = requests.get(n);
        assert(respond, 'expected page ' + n);
        requests.delete(n);
        respond({ ok: true, json: async () => (n === lost ? { first: n, pages: [''], failed: [n] } : { first: n, pages: [String(n)], failed: [] }) });
        await flush();
        assert.equal(pages[n - 1].body, n === lost ? undefined : String(n));
    }
    loader.mount();
    assert.deepEqual([...requests.keys()], [1, 2, 3, 4]);
    let result;
    loader.whenLoaded(8, 9).then(value => { result = value; });
    for (const n of [11, 12]) {
        visible = n;
        if (n === 11) document.dispatchEvent(new Event('pdf2html-page-change'));
        else container.dispatchEvent(new Event('scroll'));
    }
    assert.deepEqual([...requests.keys()], [1, 2, 3, 4, 11]);
    const readsAfterJump = reads;
    await finish(11);
    assert.deepEqual([...requests.keys()], [1, 2, 3, 4, 12]);
    await finish(12);
    await finish(1);
    assert.deepEqual([...requests.keys()], [2, 3, 4, 8]);
    assert.equal(result, undefined);
    await finish(8);
    assert.deepEqual(result, { missing: lost === 8 ? [8] : [] }, 'who waits hears that a page has no text');
    for (let i = 0; i < pages.length && requests.size; i++) await finish(requests.keys().next().value);
    assert.equal(attrs['data-reader-text'], 'complete');
    assert.equal(reads, readsAfterJump, 'inserting text should not force layout between responses');
    assert(pages.every(p => !p.pending));
    assert.equal(warnings.length, lost ? 1 : 0);
}

async function main() {
    const src = fs.readFileSync(path.resolve(__dirname, '../../assets/overlay-readertext.js'));
    const { createReaderText } = await import('data:text/javascript;base64,' + src.toString('base64'));
    for (const warm of [false, true]) for (const lost of [0, 8]) await check(createReaderText, warm, lost);
    console.log('PASS: two jumps during text loading, request limit, waiter priority, a page whose text is lost');
}
async function outage(page, origin) {
    let away = true;
    const asked = { 1: 0, 9: 0 };
    const ask = (n) => () => { asked[n]++; if (away) throw new Error('away'); };
    await page.clock.install();
    const w = await openOverlay(page, origin, { lines: { 1: [['page one', 100]], 9: [['page nine', 100]] }, late: { 1: ask(1), 9: ask(9) } });
    const text = () => page.evaluate(() => Array.from(document.querySelectorAll('.t'), (line) => line.textContent));
    await page.waitForSelector('html[data-reader-text="complete"]');
    assert.deepEqual(asked, { 1: 3, 9: 3 });
    const later = async () => { await page.clock.runFor(1000); return text(); };
    for (let i = 0; i < 5; i++) assert.deepEqual(await later(), []);
    away = false;
    await w.becomes(later, ['page one']);
    assert.equal(asked[9], 3, 'nothing is asked for a page that is not on screen');
    await w.palette('9', 'Enter');
    await w.becomes(later, ['page one', 'page nine']);
}

main().then(() => runOverlayTests([['text that could not be loaded comes when its page is on screen', outage]])).catch(error => { console.error(error); process.exitCode = 1; });
