'use strict';
// Find in the visible pages: the `/` bar, Enter, n and N.
const assert = require('node:assert/strict');
const { HASH, drawLines, openOverlay, runOverlayTests } = require('../lib/overlay-page.cjs');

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

// The box of the selected match, and the window it should be in.
const match = (page) => page.evaluate(() => { const { left, right } = getSelection().getRangeAt(0).getBoundingClientRect(); return { left, right, width: innerWidth }; });
test('a match beside the window is scrolled into view', async (page, origin) => {
    const w = await openOverlay(page, origin, { prefs: { ['pdf2html-zoom:' + HASH]: '4' },
        lines: { 1: [['zymurgy at the left', 40], ['zymurgy at the right', 60, 'left:440px']] } });
    await slash(w, 'zymurgy');
    await w.press('Enter');
    for (const key of ['n', 'n', 'N']) {
        await w.press(key);
        await w.drawn();
        const { left, right, width } = await match(page);
        assert.ok(left >= 0 && right <= width, `${key}: the match is at ${left} to ${right} of ${width}`);
    }
    await w.press('N', 'Meta+b', 'n');
    await w.becomes(async () => (await match(page)).left >= await page.evaluate(() => document.getElementById('sidebar').getBoundingClientRect().right), true, 'not under the sidebar');
});

test('a match after a Turkish İ is marked in its own place', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 1: [['İstanbul bank', 100], ['İstanbul bank notes', 200]] } });
    await slash(w, 'BANK');
    assert.equal(await count(page), '– / 2');
    await w.press('Enter');
    assert.equal(await w.selected(), 'bank');
    await w.press('n');
    assert.equal(await w.selected(), 'bank');
});

test('a Σ at the end of a word is found', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 1: [['the inverse AΣ−1 and AΣ', 100], ['ΛΟΓΟΣ and λόγος', 200]] } });
    await slash(w, 'Σ');
    assert.equal(await count(page), '– / 4');
});

test('/ and n with a modifier are not the keys of the search', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 1: [['zymurgy', 300], ['zymurgy', 340]] } });
    for (const chord of ['Control+Slash', 'Meta+Slash', 'Alt+Slash']) {
        await w.press(chord);
        assert.equal(await w.shows('search'), false, chord);
    }
    await slash(w, 'zymurgy');
    await w.press('Enter');
    const line = () => page.evaluate(() => getSelection().anchorNode.parentElement.style.top);
    assert.equal(await line(), '300px');
    await w.press('Alt+KeyN');
    assert.equal(await line(), '300px');
    await w.becomes(w.toast, 'Dark pages on');
    await w.press('Control+Slash');
    assert.equal(await w.shows('search'), false);
    await w.press('n');
    assert.equal(await line(), '340px');
});

test('Enter that ends an input method word stays in the search', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 1: [['日本語', 100]] } });
    const cdp = await page.context().newCDPSession(page);
    await w.press('/');
    await cdp.send('Input.imeSetComposition', { text: '日本', selectionStart: 2, selectionEnd: 2 });
    await w.becomes(() => count(page), '– / 1');
    await w.press('Enter');
    assert.equal(await w.shows('search'), true);
    await cdp.send('Input.insertText', { text: '日本語' });
    await w.press('Enter');
    assert.equal(await w.shows('search'), false);
    assert.equal(await w.selected(), '日本語');
});

runOverlayTests(tests);
