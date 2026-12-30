'use strict';
// Quick open: ⌘O, ⌘P and ⌘K (assets/overlay-quickopen.js).
const assert = require('node:assert/strict');
const { openOverlay, runOverlayTests } = require('../lib/overlay-page.cjs');

const tests = [];
const test = (name, run) => tests.push([name, run]);
const sections = (count, each = 1) => Array.from({ length: count }, (_, i) => ['Section ' + (i + 1), 1 + i * each]);

const view = (page) => page.evaluate(() => {
    const list = document.querySelector('.pdf2html-finder-list').getBoundingClientRect(), row = document.querySelector('.pdf2html-finder-row.active')?.getBoundingClientRect();
    const last = [...document.querySelectorAll('.pdf2html-finder-row')].at(-1).getBoundingClientRect();
    return { above: row && row.top - list.top, below: row && list.bottom - row.bottom, filled: last.bottom >= list.bottom - 10 };
});
test('⌘O opens at the current section while the library is still away', async (page, origin) => {
    const w = await openOverlay(page, origin, { outline: sections(40), library: () => {} });
    await w.palette('30', 'Enter');
    await w.becomes(w.at, 30);
    await w.quick('o');
    assert.equal(await w.active(), 'Section 30');
    const { above, below, filled } = await view(page);
    assert.ok(above > 100 && below > 100 && filled, JSON.stringify({ above, below, filled }));
});

runOverlayTests(tests);
