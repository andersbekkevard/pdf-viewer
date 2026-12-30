'use strict';
// Find in the visible pages: the `/` bar, Enter, n and N.
const assert = require('node:assert/strict');
const { drawLines, openOverlay, runOverlayTests } = require('../lib/overlay-page.cjs');

const tests = [];
const test = (name, run) => tests.push([name, run]);

const count = (page) => page.evaluate(() => document.getElementById('pdf2html-search-count')?.textContent);
const slash = async (w, text) => { await w.press('/'); await w.page.keyboard.type(text); };

test('a word typed before the text has arrived is found when it does', async (page, origin) => {
    const lines = { 1: [['a zymurgy line', 100]] };
    let arrive;
    const text = new Promise((resolve) => { arrive = resolve; });
    let w = await openOverlay(page, origin, { lines, late: { 1: () => text } });
    await slash(w, 'zymurgy');
    assert.equal(await count(page), '');
    arrive();
    await w.becomes(() => count(page), '– / 1');
    await w.press('Enter');
    await w.becomes(w.selected, 'zymurgy');

    let recognize;
    const recognized = new Promise((resolve) => { recognize = resolve; });
    await page.route('**/ocr?*', async (route) => {
        if (new URL(route.request().url()).searchParams.get('wait') !== '0') await recognized;
        else return route.fulfill({ json: { total: 1, done: 0, pages: { 1: { state: 'pending' } } } });
        return route.fulfill({ json: { total: 1, done: 1, pages: { 1: { state: 'done', html: drawLines(lines[1]) } } } });
    });
    w = await openOverlay(page, origin, { scans: [1] });
    await slash(w, 'zymurgy');
    assert.equal(await count(page), '');
    recognize();
    await w.becomes(() => count(page), '– / 1');
});

runOverlayTests(tests);
