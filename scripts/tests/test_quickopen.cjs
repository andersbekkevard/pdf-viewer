'use strict';
// Quick open: ⌘O, ⌘P and ⌘K (assets/overlay-quickopen.js).
const assert = require('node:assert/strict');
const { HASH, openOverlay, runOverlayTests } = require('../lib/overlay-page.cjs');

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

const entry = (n, more = {}) => ({ hash: 'abcdef0' + n, href: '/r/abcdef0' + n + '/x', name: 'paper ' + n, title: 'Paper ' + n, source_ref: '/docs/paper ' + n + '.pdf', count: 1, ...more });
// A library that answers when the test says so.
const heldBack = (rows) => { let give; const given = new Promise((done) => { give = done; }); return { give, answer: async (route) => { await given; await route.fulfill({ json: rows }); } }; };
test('an Enter that waits for the library ends with the next key', async (page, origin) => {
    for (const then of [['Meta+o'], ['p', 'a']]) {
        const library = heldBack([entry(1), entry(2)]);
        const w = await openOverlay(page, origin, { outline: sections(10, 4), library: library.answer });
        await w.palette('9', 'Enter');
        await w.becomes(w.at, 9);
        await w.quick('p');
        await w.press('Enter', ...then);
        const answered = page.waitForResponse('**/library?*');
        library.give();
        await answered;
        await w.press('Shift');
        await w.drawn();
        assert.equal(await w.shows('finder'), true, then.join());
        assert.equal(new URL(page.url()).pathname, `/r/${HASH}/made-up`);
        await page.unroute('**/library?*');
    }
});
test('an Enter before the library is there opens the previous document', async (page, origin) => {
    const library = heldBack([entry(1), entry(2, { previous: true })]);
    const w = await openOverlay(page, origin, { library: library.answer });
    await page.route('**/r/abcdef*/x', (route) => route.fulfill({ contentType: 'text/html', body: 'another document' }));
    await w.quick('p');
    await w.press('Enter');
    library.give();
    await page.waitForURL('**/r/abcdef02/x');
});

test('the selected row is whole at the end of the list', async (page, origin) => {
    const w = await openOverlay(page, origin, { outline: sections(40) });
    await w.quick('o');
    for (const steps of [20, 19]) {
        await w.press(...Array(steps).fill('ArrowDown'));
        await w.drawn();
        const below = await page.evaluate(() => document.querySelector('.pdf2html-finder-list').getBoundingClientRect().bottom - document.querySelector('.pdf2html-finder-row.active').getBoundingClientRect().bottom);
        assert.ok(below >= 0, `${await w.active()} ends ${-below} px below the list`);
    }
    assert.equal(await w.active(), 'Section 40');
});

test('a document that arrives late is selected, unless the reader chose a row', async (page, origin) => {
    for (const chosen of [false, true]) {
        const library = heldBack(Array.from({ length: 30 }, (_, i) => entry(i, { title: 'Zymurgy ' + i })));
        const w = await openOverlay(page, origin, { library: library.answer, outline: [['Zymurgy in general', 5], ['Zymurgy', 9]] });
        await w.quick('k', chosen ? 'zymurgy' : 'zymurgy 7');
        if (chosen) await w.press('ArrowDown');
        const before = await w.active(), few = (await w.rows()).length;
        library.give();
        await w.becomes(async () => (await w.rows()).length > few, true);
        if (!chosen) { assert.match(before, /^Find/); assert.equal(await w.active(), 'Zymurgy 7'); }
        else {
            assert.equal(await w.active(), before);
            const seen = await page.evaluate(() => { const row = document.querySelector('.pdf2html-finder-row.active').getBoundingClientRect(), list = document.querySelector('.pdf2html-finder-list').getBoundingClientRect(); return row.top >= list.top && row.bottom <= list.bottom; });
            assert.ok(seen);
        }
        await page.unroute('**/library?*');
    }
});

test('the page list shows text that was recognized since', async (page, origin) => {
    // Page 1 is a scan; the daemon has its text when `recognized` says so.
    let recognized = false;
    await page.route('**/r/*/ocr?*', async (route) => {
        await route.fulfill({ json: { total: 1, done: +recognized, pages: { 1: recognized
            ? { state: 'done', html: '<div class="t ocr" style="left:60px;top:40px;font-size:14px">Recognized heading</div>' } : { state: 'pending' } } } });
    });
    const w = await openOverlay(page, origin, { pages: 3, scans: [1] });
    await w.quick('o');
    assert.equal((await w.rows())[0], 'Page 1');
    await w.press('Escape');
    recognized = true;
    await page.waitForSelector('.t.ocr', { state: 'attached' });
    await w.quick('o', 'recog');
    assert.equal(await w.active(), 'Recognized heading');
});

test('a pin is previewed at its own place on the page', async (page, origin) => {
    await page.setViewportSize({ width: 1000, height: 1200 });
    const w = await openOverlay(page, origin, { outline: sections(10, 4) });
    const pages = () => page.evaluate(() => { const box = document.getElementById('pf6').getBoundingClientRect(); return [box.top, box.height]; });
    await w.palette('6', 'Enter');
    const [, height] = await pages();
    await w.scroll(await w.top() + 0.7 * height);
    await w.palette('pin', 'Enter');
    await w.palette('20', 'Enter');
    await w.becomes(w.at, 20);
    await w.quick('o');
    await w.press('ArrowUp');
    while (!/^Section 2/.test(await w.active()) || await page.locator('.pdf2html-finder-row.active .letter').count() === 0) await w.press('ArrowUp');
    await w.drawn();
    const panel = await page.evaluate(() => document.querySelector('.pdf2html-finder').getBoundingClientRect().bottom);
    const [top] = await pages();
    const at = top + 0.7 * height - 8;       // a page jump leaves 8 px above the page
    assert.ok(at > panel && at < panel + 20, `the pin is at ${at}, the panel ends at ${panel}`);
});

test('a new tab stays on the site when its address starts with two slashes', async (page, origin) => {
    const w = await openOverlay(page, origin, { outline: sections(10, 4), address: '//paper.pdf', embedded: {} });
    await page.evaluate(() => { window.open = (url) => { window.opened = new URL(url, location.href).href; }; });
    await w.quick('o', 'section 2');
    await w.press('Meta+Enter');
    assert.equal(await page.evaluate(() => window.opened), origin + '//paper.pdf#pf5');
});

test('the ages of the documents', async (page, origin) => {
    const now = new Date(2026, 5, 10, 10, 0, 0);
    await page.clock.setFixedTime(now);
    const ages = [[30, 'now'], [3580, '59 min ago'], [3600, '1 h ago'], [85500, '23 h ago'], [33 * 3600, 'yesterday'], [35 * 3600, '2 days ago'],
        [13 * 86400, '13 days ago'], [14 * 86400, '2 weeks ago'], [70 * 86400, '2 months ago']];
    const w = await openOverlay(page, origin, { library: ages.map(([seconds], i) => entry(i, { last_read: now / 1000 - seconds })) });
    await w.quick('p');
    await w.becomes(() => page.locator('.pdf2html-finder-row .hint').allInnerTexts(), ages.map(([, text]) => text));
});

runOverlayTests(tests);
