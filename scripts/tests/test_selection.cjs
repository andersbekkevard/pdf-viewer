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

const long = 'words that fill the column from its left edge to its right edge, line after line';
// Drags from the third letter of a line to a point given as x and y from the
// top left corner of the page, in its px. Returns the selected lines.
async function drag(page, start, [x, y], n = 1) {
    const [from, to] = await page.evaluate(([text, left, top, id]) => {
        const line = Array.from(document.querySelectorAll('.t')).find((t) => t.textContent.startsWith(text));
        const range = document.createRange(), box = document.getElementById('pf' + id).getBoundingClientRect(), zoom = box.width / 600;
        range.setStart(line.firstChild, 2);
        range.setEnd(line.firstChild, 3);
        const letter = range.getBoundingClientRect();
        return [[letter.left + 1, letter.top + letter.height / 2], [box.left + left * zoom, box.top + top * zoom]];
    }, [start, x, y, n]);
    await page.mouse.move(...from);
    await page.mouse.down();
    await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, { steps: 4 });
    await page.mouse.move(...to, { steps: 4 });
    await page.mouse.up();
    return (await page.evaluate(() => String(getSelection()))).split('\n').filter(Boolean);
}
test('a drag into the right margin beside a short last line keeps that line', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 1: [['1 ' + long, 100], ['2 ' + long, 118], ['3 short line.', 136], ['4 ' + long, 190]] } });
    const edge = await page.evaluate(() => { const line = document.querySelector('.t'); return 60 + line.offsetWidth; });
    for (const beside of [-20, 5, 25]) {
        const lines = await drag(page, '1 ', [edge + beside, 143]);
        assert.deepEqual([lines.length, lines.at(-1)], [3, '3 short line.'], `${beside} px beside the column`);
        await w.press('Escape');
    }
    // Level with a full line it ends there.
    assert.equal((await drag(page, '1 ', [edge + 25, 125])).length, 2);
});

test('beside a short line of a scan that lies askew, a drag keeps that line', async (page, origin) => {
    for (const angle of [0, 2, -2]) {
        const w = await openOverlay(page, origin, { lines: { 1: [['1 ' + long, 100], ['2 ' + long, 118], ['3 short line.', 136], ['4 ' + long, 154], ['5 ' + long, 172]]
            .map(([text, top]) => [text, top, `transform:rotate(${angle}deg)`]) } });
        const cos = Math.cos(angle * Math.PI / 180), sin = Math.sin(angle * Math.PI / 180);
        for (const along of [200, 300, 400]) {
            // Half way up the third line, so far along it.
            const lines = await drag(page, '1 ', [60 + along * cos - 7 * sin, 136 + along * sin + 7 * cos]);
            assert.deepEqual([lines.length, lines.at(-1)], [3, '3 short line.'], `${angle} degrees, ${along} px along`);
            await w.press('Escape');
        }
    }
});

test('a Shift-drag into the gap between two pages ends on the page where the selection started', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 2: [['two ' + long, 700]], 3: [['three ' + long, 60]] }, prefs: { ['pdf2html-zoom:' + HASH]: '1' } });
    await w.scroll(1200);
    // Points on the two lines, and the middle of the gap.
    const at = await page.evaluate(() => {
        const [two, three] = ['#pf2 .t', '#pf3 .t'].map((line) => document.querySelector(line).getBoundingClientRect());
        const gap = (document.getElementById('pf2').getBoundingClientRect().bottom + document.getElementById('pf3').getBoundingClientRect().top) / 2;
        return { 2: [two.left + 100, two.top + 7], 3: [three.left + 200, three.top + 7], gap: [two.left + 150, gap] };
    });
    for (const [from, other] of [[2, 3], [3, 2]]) {
        await page.mouse.click(...at[from]);
        await page.keyboard.down('Shift');
        await page.mouse.move(...at[other]);
        await page.mouse.down();
        await page.mouse.move(...at.gap, { steps: 8 });
        await page.mouse.up();
        await page.keyboard.up('Shift');
        const pages = await page.evaluate(() => { const range = getSelection().getRangeAt(0); return [range.startContainer, range.endContainer].map((node) => node.parentElement.closest('.pf').id); });
        assert.deepEqual(pages, ['pf' + from, 'pf' + from]);
        await w.press('Escape');
    }
});

runOverlayTests(tests);
