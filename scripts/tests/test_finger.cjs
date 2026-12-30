'use strict';
// Ctrl-f: hints on the addresses, DOIs, ISBNs and long IDs on screen.
const assert = require('node:assert/strict');
const { openOverlay, runOverlayTests } = require('../lib/overlay-page.cjs');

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

runOverlayTests(tests);
