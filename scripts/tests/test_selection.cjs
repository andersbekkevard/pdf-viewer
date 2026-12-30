'use strict';
// Selecting: by page and chapter, where a drag ends, and how the text layer fits.
const assert = require('node:assert/strict');
const { openOverlay, runOverlayTests } = require('../lib/overlay-page.cjs');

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

runOverlayTests(tests);
