'use strict';
// The sidebar at a PDF's own address: the overlay on a made-up document, with
// a transport that notes every image it is asked for and told to free.
const assert = require('node:assert/strict');
const { runPageTests } = require('../lib/asset-page.cjs');

const tests = [];
const test = (name, run) => tests.push([name, run]);

// stored: preferences. state: what the daemon keeps for this document.
async function open(page, origin, { pages = 40, stored = {}, state = {} } = {}) {
    await page.goto(origin + '/');
    await page.evaluate(async ({ pages, stored, state }) => {
        const frame = (n, width) => `<div id="pf${n.toString(16)}" class="pf" data-page-no="${n.toString(16)}" style="width:${width}px;height:800px"><div class="pc">
            <img class="bi" alt="" data-reader-raster="/r/feedface/p/${n}/" data-reader-max-width="6000" data-reader-page-size="${width} 800"></div></div>`;
        const numbers = Array.from({ length: pages }, (_, i) => i + 1);
        document.getElementById('page-container').innerHTML = numbers.map((n) => frame(n, 600)).join('');
        const { mountOverlay } = await import('/_assets/overlay.js');
        const { connect } = await import('/_assets/overlay-daemon.js');
        window.asked = [];
        window.freed = [];
        const kept = new Map(Object.entries(stored));
        connect({
            fetch: async () => new Response('{}', { status: 404 }),
            storage: { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value), removeItem: (key) => kept.delete(key) },
            query: new URLSearchParams(), location, history, readerState: state,
            async image(url) {
                window.asked.push(url);
                const width = Number(/(\d+)\.png$/.exec(url)[1]);
                const canvas = new OffscreenCanvas(width, Math.ceil(width * 4 / 3) + 1);
                canvas.getContext('2d');
                return URL.createObjectURL(await canvas.convertToBlob());
            },
            release(src) { window.freed.push(src); URL.revokeObjectURL(src); },
        });
        const mounted = mountOverlay();
        // The complete document that a streamed open ends with.
        window.resolveWidth = (n, width) => mounted.resolvePageSizes(new DOMParser().parseFromString(
            numbers.map((each) => frame(each, each === n ? width : 600)).join(''), 'text/html'));
        window.frames2 = async () => { for (let i = 0; i < 2; i++) await new Promise((done) => requestAnimationFrame(done)); };
    }, { pages, stored, state });
}
const thumbnails = (page) => page.evaluate(() => window.asked.filter((url) => url.endsWith('/240.png')));

test('moving through the pins loads each page image once, and a removed pin frees its own', async (page, origin) => {
    const pins = [1, 2, 3].map((n) => ({ id: 'pin' + n, number: n, page: n, x: 0, y: 0.1, title: 'Pin', section: '', ts: n }));
    await open(page, origin, { stored: { 'pdf2html-sidebar-tab': 'pins' }, state: { pins: { value: pins, ts: 3 } } });
    await page.keyboard.press('Meta+b');
    const loaded = () => page.waitForFunction(() => [...document.querySelectorAll('.pdf2html-pin-jump img')].every((img) => img.naturalWidth > 1));
    await loaded();
    for (let i = 0; i < 5; i++) { await page.keyboard.press('ArrowDown'); await page.evaluate(() => window.frames2()); }
    await loaded();
    assert.equal(await page.locator('.pdf2html-pin-row.pdf2html-selected').innerText().then((text) => text[0]), '3');
    assert.equal((await thumbnails(page)).length, 3);
    const second = await page.locator('.pdf2html-pin-jump img').nth(1).getAttribute('src');
    await page.locator('.pdf2html-pin-remove').nth(1).click();
    assert.equal(await page.locator('.pdf2html-pin-row').count(), 2);
    assert.deepEqual(await page.evaluate(() => window.freed), [second]);
});

test('page thumbnails load before they are scrolled into view', async (page, origin) => {
    await open(page, origin, { stored: { 'pdf2html-sidebar-tab': 'thumbs' } });
    await page.keyboard.press('Meta+b');
    await page.waitForFunction(() => window.asked.some((url) => url.endsWith('/p/1/240.png')));
    await page.evaluate(() => window.frames2());
    const asked = (await thumbnails(page)).map((url) => Number(url.split('/')[4]));
    const below = await page.evaluate(() => {
        const bottom = document.getElementById('pdf2html-sidebar-body').getBoundingClientRect().bottom;
        return [...document.querySelectorAll('.pdf2html-thumb')].map((card) => card.getBoundingClientRect().top - bottom);
    });
    assert.deepEqual(asked.sort((a, b) => a - b), below.flatMap((distance, i) => distance < 600 ? [i + 1] : []));
    assert.ok(below[asked.at(-1) - 1] > 300 && asked.length < 40);
});

test('a wide page whose size arrives late stays clear of the open sidebar', async (page, origin) => {
    await open(page, origin);
    await page.keyboard.press('Meta+b');
    const gap = () => page.evaluate(async () => {
        for (let i = 0; i < 6; i++) await window.frames2();
        const wide = document.getElementById('pf5'), root = document.getElementById('page-container');
        root.scrollLeft = 0;
        return Math.round(wide.getBoundingClientRect().left - document.getElementById('sidebar').getBoundingClientRect().right);
    });
    assert.ok(await gap() >= 0);
    await page.evaluate(() => window.resolveWidth(5, 750));
    const left = await gap();
    assert.ok(left >= 0 && left <= 14, `${left} px from the sidebar`);
});

runPageTests(tests, (pathname) => {
    if (pathname === '/') return { type: 'text/html', body: `<!DOCTYPE html><html data-pdf2html-representation="raster-v1" data-reader-text="complete"><head>
        <meta name="pdf2html-hash" content="feedface"><link rel="icon" href="data:,"><link rel="stylesheet" href="/_assets/overlay.css">
        <style>#page-container{position:absolute;inset:0;overflow:auto}.pf{position:relative;margin:13px auto}</style></head>
        <body><div id="sidebar"><div id="outline"></div></div><div id="page-container"></div></body></html>` };
}).catch((error) => { console.error(error); process.exitCode = 1; });
