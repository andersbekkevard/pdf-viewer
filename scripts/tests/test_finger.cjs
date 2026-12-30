'use strict';
// Ctrl-f: hints on the addresses, DOIs, ISBNs and long IDs on screen.
const assert = require('node:assert/strict');
const { HASH, openOverlay, runOverlayTests } = require('../lib/overlay-page.cjs');

const tests = [];
const test = (name, run) => tests.push([name, run]);

const hints = (page) => page.locator('.pdf2html-finger-label').allInnerTexts();
// Each text on a line of its own, and what its only hint copies.
async function copies(page, origin, expected) {
    const w = await openOverlay(page, origin, { lines: { 1: Object.keys(expected).map((text, i) => [text, 40 + 40 * i]) } });
    for (const [i, value] of Object.values(expected).entries()) {
        await w.press('Control+f');
        assert.equal((await hints(page)).length, Object.keys(expected).length);
        await w.press('esqchln'[i]);
        await w.becomes(() => page.evaluate(() => document.getElementById('pdf2html-toast')?.textContent), 'Copied ' + value);
    }
}

test('a DOI in parentheses is copied without the last one', (page, origin) => copies(page, origin, {
    '(doi:10.1145/3292500.3330701).': 'doi:10.1145/3292500.3330701',
    '[10.1145/3292500.3330702]': '10.1145/3292500.3330702',
    'in 10.1016/S0140-6736(05)67890-1, and': '10.1016/S0140-6736(05)67890-1',
    'see 10.1016/0021-9991(80)': '10.1016/0021-9991(80)',
}));

test('an address at the end of a sentence in parentheses is copied without the full stop', (page, origin) => copies(page, origin, {
    '(See https://example.com/foo.)': 'https://example.com/foo',
    '(See [https://example.com/bar].).': 'https://example.com/bar',
}));

test('an address keeps the parentheses that are its own', (page, origin) => copies(page, origin, {
    '(https://en.wikipedia.org/wiki/A_(b))': 'https://en.wikipedia.org/wiki/A_(b)',
    'https://en.wikipedia.org/wiki/C_(d)': 'https://en.wikipedia.org/wiki/C_(d)',
}));

test('a very long row of parentheses does not hold up the hints', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 1: [['https://example.com/x' + ')'.repeat(16000), 40, 'white-space:nowrap;']] } });
    const spent = await page.evaluate(() => {
        const start = performance.now();
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
        return performance.now() - start;
    });
    assert.deepEqual(await hints(page), ['e']);
    assert(spent < 400, `${Math.round(spent)} ms`);
    await w.press('e');
    await w.becomes(w.toast, 'Copied https://example.com/x');
});

test('a newer kind of UUID is one ID', (page, origin) => copies(page, origin, {
    '018f3c1e-7b2a-7c3d-9e4f-0123456789ab': '018f3c1e-7b2a-7c3d-9e4f-0123456789ab',
    '6ba7b810-9dad-41d1-80b4-00c04fd430c8': '6ba7b810-9dad-41d1-80b4-00c04fd430c8',
}));

test('what is typed into a panel is not taken by the hints under it', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 1: [['https://example.com/a', 40]] } });
    for (const [key, input] of [[':', 'palette'], ['Meta+k', 'finder']]) {
        await w.press('Control+f', key);
        await page.waitForSelector(`#pdf2html-${input}-input`);
        assert.deepEqual(await hints(page), []);
        await page.keyboard.type('sequel');
        assert.equal(await page.inputValue(`#pdf2html-${input}-input`), 'sequel');
        assert.equal(await w.toast(), '');
        await w.press('Escape');
    }
});

test('the hints go when the page is zoomed', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 1: [['https://example.com/a', 40]] }, prefs: { ['pdf2html-zoom:' + HASH]: '1' } });
    await w.press('Control+f');
    assert.deepEqual(await hints(page), ['e']);
    await w.press('Meta+Minus');
    await w.becomes(() => hints(page), []);
    assert.equal(await w.top(), 0, 'nothing scrolled');
});

runOverlayTests(tests);
