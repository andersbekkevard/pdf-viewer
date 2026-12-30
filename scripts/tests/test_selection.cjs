'use strict';
// Selecting: by page and chapter, where a drag ends, and how the text layer fits.
const assert = require('node:assert/strict');
const { HASH, openOverlay, runOverlayTests } = require('../lib/overlay-page.cjs');

const tests = [];
const test = (name, run) => tests.push([name, run]);

// Selects the first word of the first line of a page.
const word = (page, n) => page.evaluate((id) => {
    const text = document.querySelector(`#pf${id} .t`).firstChild;
    getSelection().setBaseAndExtent(text, 0, text, text.length);
}, n);
test('c selects a chapter that begins or ends on a page without text', async (page, origin) => {
    const w = await openOverlay(page, origin, { outline: [['One', 1], ['Two', 5]],
        lines: { 2: [['two', 100]], 3: [['three', 100], ['more', 200]], 5: [['five', 100]] } });
    await w.palette('2', 'Enter');
    await word(page, 2);
    await w.press('c');
    assert.equal((await w.selected()).trim(), 'two\nthree\nmore');
    await w.drawn();
    assert.equal(await w.at(), 2);
});

test('e and q take a selection past a page without text', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 4: [['four', 100], ['more', 200]], 6: [['six', 100]] } });
    await w.palette('4', 'Enter');
    await word(page, 4);
    await w.press('e');
    assert.equal((await w.selected()).trim(), 'four\nmore');
    await w.becomes(w.at, 5);
    await w.press('e', 'e');
    assert.equal((await w.selected()).trim(), 'four\nmore\nsix');
    await w.press('q', 'q');
    assert.equal((await w.selected()).trim(), 'four\nmore');
    await w.press('q');
    assert.equal((await w.selected()).trim(), 'four\nmore');
});

test('a quote names only the pages that are in it', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 2: [['two', 100]], 3: [['three', 100], ['more', 200]], 4: [['four', 100]] } });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    const quote = async () => {
        await page.evaluate(() => navigator.clipboard.writeText(''));
        await w.palette('yank quote', 'Enter');
        await w.becomes(async () => (await w.toast()).startsWith('Copied quote'), true);
        const [text, , reference, link] = (await page.evaluate(() => navigator.clipboard.readText())).split('\n');
        return [text, reference, link.replace(/.*#/, '')];
    };
    const place = (from, to) => page.evaluate(([a, b]) => {
        const at = ([n, end]) => { const text = Array.from(document.querySelectorAll(`#pf${n} .t`)).at(end ? -1 : 0).firstChild; return [text, end ? text.length : 0]; };
        getSelection().setBaseAndExtent(...at(a), ...at(b));
    }, [from, to]);
    await place([3, 0], [3, 1]);
    await w.press('e');
    assert.deepEqual(await quote(), ['> three more', 'Made up, p. 3', 'page=3']);
    await place([3, 1], [3, 0]);
    await w.press('q');
    assert.deepEqual(await quote(), ['> three more', 'Made up, p. 3', 'page=3']);
    await place([3, 0], [4, 1]);
    assert.deepEqual(await quote(), ['> three more four', 'Made up, pp. 3–4', 'page=3']);
});

// How wide each line of a page is, in px of the page. It is to be 200.
const wide = (text) => `<span data-w="200">${text}</span>`;
const widths = (page, n) => page.evaluate((id) => Array.from(document.querySelectorAll(`#pf${id} [data-w]`), (span) => Math.round(600 * span.getBoundingClientRect().width / document.getElementById('pf' + id).getBoundingClientRect().width)), n);
test('text of a page that a zoom or a taller window brings on screen fits the page', async (page, origin) => {
    const lines = Object.fromEntries([1, 2, 3].map((n) => [n, [[wide('selectable text'), 100]]]));
    const w = await openOverlay(page, origin, { lines, prefs: { ['pdf2html-zoom:' + HASH]: '1.5' } });
    assert.deepEqual([await widths(page, 1), await w.top()], [[200], 0]);
    await w.palette('zoom 0.6', 'Enter');
    await w.becomes(() => widths(page, 2), [200]);
    await page.setViewportSize({ width: 1000, height: 1200 });
    await w.becomes(() => widths(page, 3), [200]);
    assert.equal(await w.top(), 0);
});

test('text with accents of their own is as wide as on the page', async (page, origin) => {
    const texts = ['\u00e9te\u0301 re\u0301pe\u0301te\u0301 a\u0300 l\u2019e\u0301cole', '\u0939\u093f\u0928\u094d\u0926\u0940 \u092e\u0947\u0902', 'plain text', '\ud835\udc65 = \ud835\udc66'];
    await openOverlay(page, origin, { lines: { 1: texts.map((text, i) => [wide(text), 40 + 40 * i]) } });
    assert.deepEqual(await widths(page, 1), texts.map(() => 200));
});

runOverlayTests(tests);
