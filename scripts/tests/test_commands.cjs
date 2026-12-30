'use strict';
// The `:` palette, the motions with a number, Settings, the cheatsheet and
// what the library commands do.
const { openOverlay, runOverlayTests } = require('../lib/overlay-page.cjs');

const tests = [];
const test = (name, run) => tests.push([name, run]);

test('a number before a capital motion counts', async (page, origin) => {
    const w = await openOverlay(page, origin, { outline: Array.from({ length: 14 }, (_, i) => ['Chapter ' + (i + 1), 1 + 3 * i]) });
    await w.palette('31', 'Enter');
    await w.becomes(w.at, 31);
    await w.press('3', 'Shift+C');
    await w.becomes(w.at, 22);
    await w.press('1', '0', 'Shift+E');
    await w.becomes(w.at, 12);
});

runOverlayTests(tests);
