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

test('"You are here" is the reader\'s own section during a preview', async (page, origin) => {
    const w = await openOverlay(page, origin, { outline: sections(10, 4) });
    const here = () => page.evaluate(() => document.querySelector('.here')?.closest('.pdf2html-finder-row').querySelector('.primary').textContent);
    await w.palette('5', 'Enter');
    await w.becomes(w.at, 5);
    await w.quick('o');
    assert.deepEqual([await w.active(), await here()], ['Section 2', 'Section 2']);
    const from = await w.top();
    await w.press(...Array(6).fill('ArrowDown'));
    await w.becomes(async () => await w.top() > from + 5000, true);
    await w.press('x', 'Backspace');
    await w.drawn();
    assert.deepEqual([await w.active(), await here()], ['Section 2', 'Section 2']);
    await w.press(...Array(6).fill('ArrowDown'));
    await w.becomes(async () => await w.top() > from + 5000, true);
    await w.press('Meta+k');
    await w.drawn();
    assert.equal((await w.rows())[0], 'Section 3', 'next in this document');
});

test('Escape goes back to the place that was read, also after a zoom', async (page, origin) => {
    const w = await openOverlay(page, origin, { outline: sections(10, 4) });
    const place = () => page.evaluate(() => {
        const pf = [...document.querySelectorAll('.pf')].find((each) => each.getBoundingClientRect().bottom > 0), box = pf.getBoundingClientRect();
        return [pf.id, (-box.top / box.height).toFixed(2)];
    });
    await w.scroll(12000);
    const before = await place();
    await w.quick('o');
    await w.press('ArrowDown', 'ArrowDown');
    await w.drawn();
    const zoom = () => page.evaluate(() => document.getElementById('page-container').style.getPropertyValue('--pdf2html-zoom'));
    const old = await zoom();
    await w.press('Meta+Equal');
    await w.becomes(async () => await zoom() !== old, true);
    await w.press('Escape');
    await w.becomes(place, before);
});

runOverlayTests(tests);
