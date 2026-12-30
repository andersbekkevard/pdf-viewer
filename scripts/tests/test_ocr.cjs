'use strict';
// Scanned pages: when their text is asked for, and what a failed request costs.
const assert = require('node:assert/strict');
const { drawLines, openOverlay, runOverlayTests } = require('../lib/overlay-page.cjs');

const tests = [];
const test = (name, run) => tests.push([name, run]);

// The daemon's /ocr: every page is recognized as soon as it is waited for.
// fails(waits) → true for a request that is to break off. Returns the requests.
async function recognizer(page, scans, fails = () => false) {
    const asked = [], done = new Set();
    await page.route('**/ocr?*', (route) => {
        const query = new URL(route.request().url()).searchParams, waits = query.get('wait') !== '0';
        const numbers = query.get('pages').split(',').flatMap((part) => { const [from, to = from] = part.split('-').map(Number); return scans.filter((n) => n >= from && n <= to); });
        asked.push(numbers);
        if (fails(waits)) return route.fulfill({ status: 502, body: '' });
        if (waits) numbers.forEach((n) => done.add(n));
        return route.fulfill({ json: { total: scans.length, done: done.size,
            pages: Object.fromEntries(numbers.map((n) => [n, done.has(n) ? { state: 'done', html: drawLines([['page ' + n, 100]]) } : { state: 'pending' }])) } });
    });
    return asked;
}
const text = (page) => page.evaluate(() => Array.from(document.querySelectorAll('.t'), (line) => line.textContent));
const pill = (page) => page.evaluate(() => document.getElementById('pdf2html-ocr-status').textContent);

test('one failed look at what is ready does not end the recognition', async (page, origin) => {
    const scans = [1, 2, 3, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31];
    let looks = 0;
    await recognizer(page, scans, (waits) => !waits && ++looks === 1);
    const w = await openOverlay(page, origin, { scans });
    await w.becomes(async () => (await text(page)).length, scans.length);
    assert.equal(await pill(page), '');
});

runOverlayTests(tests);
