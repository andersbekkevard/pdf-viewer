'use strict';
// Where the reader is, was and goes (assets/overlay-navigation.js) with the
// real document model, zoom and state on a page without a browser.
const assert = require('node:assert/strict');
const { openReader, runTests } = require('../lib/reader-world.cjs');

const tests = [];
const test = (name, run) => tests.push([name, run]);
const chapters = (...entries) => entries.map(([label, page, y = 0]) => ({ label, page, y }));

test('an outline entry for an early page after the chapters does not name the later pages', async () => {
    const w = await openReader({ outline: chapters(['One', 5], ['Two', 20], ['List of figures', 3]) });
    w.navigation.gotoPage(25);
    await w.run(100);
    assert.equal(w.navigation.chapter().label, 'Two');
    assert.deepEqual(w.navigation.chapterRange(25), { start: 20, end: 61, label: 'Two' });
    assert.equal(w.navigation.chapterAt(4).label, 'List of figures');
});

const early = chapters(['A', 5], ['B', 20], ['C', 30]);
test('3c on the cover goes three chapters on', async () => {
    const w = await openReader({ outline: early });
    w.navigation.gotoChapterBy(3);
    await w.run(100);
    assert.equal(w.navigation.page(), 30);
});

test('two chapter keys within one frame move two chapters', async () => {
    const w = await openReader({ outline: early });
    await w.run(100);
    w.navigation.gotoChapterBy(1);
    w.navigation.gotoChapterBy(1);
    await w.run(100);
    assert.equal(w.navigation.page(), 20);
});

runTests(tests);
