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

const low = chapters(['A', 2], ['B', 10, 800], ['C', 11, 500], ['D', 20]);
test('the section picked in the outline stays the current one after the jump', async () => {
    const w = await openReader({ outline: low });
    const b = w.navigation.entries()[1];
    const seen = [];
    w.document.addEventListener('pdf2html-chapter-change', (e) => seen.push(e.detail.entry?.label));
    w.navigation.gotoEntry(b);
    await w.run(400);
    assert.equal(w.navigation.page(), 11, 'page 11 fills most of the screen');
    assert.equal(w.navigation.chapter(), b);
    assert.deepEqual(seen, ['B']);
    w.navigation.setMark('a');
    assert.equal(w.navigation.marks().a.label, 'B');
    assert.deepEqual(w.navigation.chapterRange(w.navigation.chapterPage()), { start: 10, end: 11, label: 'B' });
    // Read on until the picked heading's page has gone.
    w.scrollTo(10300);
    await w.run(400);
    assert.equal(w.navigation.chapter().label, 'C');
});

test('C goes on back past a heading low on its page, and c skips no chapter', async () => {
    const w = await openReader({ outline: low });
    const [a, b, c] = w.navigation.entries();
    w.navigation.gotoEntry(c);
    await w.run(400);
    const visited = [];
    for (const step of [-1, -1, 1, 1]) {
        w.navigation.gotoChapterBy(step);
        await w.run(400);
        visited.push(w.root.scrollTop);
    }
    const top = (entry) => (entry.page - 1) * 1000 + entry.point.y;
    assert.deepEqual(visited, [b, a, b, c].map(top));
});

test('a new jump leaves nothing to go forward to', async () => {
    const w = await openReader();
    for (const page of [10, 20]) { w.navigation.gotoPage(page); await w.run(400); }
    w.navigation.back();
    await w.run(400);
    while (w.root.scrollTop) {               // scroll back to where the first jump began
        w.scrollTo(w.root.scrollTop - 500);
        await w.frame();
    }
    w.navigation.gotoPage(40);
    await w.run(400);
    assert.equal(w.navigation.forward(), null);
});

test('undoing gg returns to the column that was read', async () => {
    const w = await openReader({ zoom: '3' });
    w.scrollTo(30000, 500);
    await w.run(600);
    w.scrollTo(0, 500);
    await w.run(600);
    w.navigation.back();
    assert.deepEqual([Math.round(w.root.scrollTop), Math.round(w.root.scrollLeft)], [30000, 500]);
});

test('zooming deep in a long document leaves the jump history alone', async () => {
    const w = await openReader({ pages: 160 });
    w.navigation.gotoPage(100);
    await w.run(600);
    w.zoom.scaleBy(1 / 0.9);                 // ⌘+: the page moves before its new image is there
    await w.run(200, { hold: true });
    assert.equal(w.navigation.back()?.page, 1, 'back goes to where the reader was before :100');
});

test('a zoom that cannot be drawn leaves the jump history alone', async () => {
    const w = await openReader({ pages: 160 });
    w.navigation.gotoPage(100);
    await w.run(600);
    w.zoom.scaleBy(1 / 0.9);
    await w.run(400, { hold: true });
    w.deliver(false);                        // the page goes back to its old size
    await w.run(200);
    assert.equal(w.zoom.current(), 1);
    assert.equal(w.navigation.back()?.page, 1);
});

// The complete document that a streamed open ends with: pages 2 on are taller.
const complete = (w, height) => ({ getElementById(id) {
    const page = w.pages.find((p) => p.id === id);
    if (!page || page.number === 1) return null;
    const img = { dataset: { readerRaster: `/r/h/p/${page.number}/`, readerPageSize: `600 ${height}` },
        getAttribute: (name) => name === 'data-reader-page-size' ? `600 ${height}` : null };
    return { style: { width: '600px', height: height + 'px' }, querySelector: () => img };
} });
test('the true page sizes of a streamed document are not a jump', async () => {
    const w = await openReader({ pages: 160, saved: { position: { page: 100, anchor: { page: 100, y: 0.3, x: -0.3 }, ts: 1000 } } });
    await w.run(1000);
    w.resolvePageSizes(complete(w, 1050));
    await w.run(400);
    assert.equal(w.navigation.page(), 100);
    assert.equal(w.navigation.back(), null);
});

const place = (page, y = 0.3) => ({ page, anchor: { page, y, x: -0.3 } });
const kept = (w) => w.sent.filter((row) => row.key === 'position').map((row) => row.value.page);
for (const saved of [{ position: { ...place(5), ts: 1000 } }, {}]) {
    test('a slow answer from the PDF service still brings the newer place' + (saved.position ? '' : ' to a new browser'), async () => {
        const w = await openReader({ pages: 100, saved, daemon: { row: { value: place(80), ts: 2000 }, after: 3000 } });
        await w.run(4000);
        assert.equal(w.navigation.page(), 80);
        assert(kept(w).every((page) => page === 80), 'the old place is not sent: ' + kept(w));
        assert.equal(w.documentState.get('position').page, 80);
    });
}
test('reading before a slow answer arrives is kept', async () => {
    const w = await openReader({ pages: 100, saved: { position: { ...place(5), ts: 1000 } }, daemon: { row: { value: place(80), ts: 2000 }, after: 3000 } });
    await w.run(500);
    w.scrollTo(7000);
    await w.run(4000);
    assert.equal(w.navigation.page(), 8);
    assert.equal(kept(w).at(-1), 8);
});

test('resizing the window of a tab that is only open keeps the shared position', async () => {
    const w = await openReader({ zoom: 'auto', ownPlace: place(20), daemon: { row: { value: place(50), ts: 2000 } } });
    await w.run(1000);
    w.resize({ width: 600 });
    await w.run(1500);
    assert.equal(w.zoom.current(), 0.85, 'the page fits the new width');
    assert.equal(w.navigation.page(), 20);
    assert.deepEqual(kept(w), []);
    w.scrollTo(w.root.scrollTop + 400);
    await w.run(1000);
    assert.equal(kept(w).at(-1), 21, 'reading in it does count');
});
test('resizing a tab that was read earlier does not make its place the newest', async () => {
    const w = await openReader({ zoom: 'auto' });
    await w.run(500);
    w.navigation.gotoPage(20);
    await w.run(1500);
    const before = kept(w).length;
    w.resize({ width: 600 });
    await w.run(1500);
    assert.equal(w.zoom.current(), 0.85);
    w.document.visibilityState = 'hidden';
    w.document.dispatchEvent(new Event('visibilitychange'));
    assert.equal(kept(w).length, before);
});

test('a tab whose place the new version no longer has opens at its last page', async () => {
    const w = await openReader({ ownPlace: place(90), daemon: { row: { value: place(5), ts: 2000 } } });
    await w.run(1000);
    assert.equal(w.navigation.page(), 60);
    assert.deepEqual(kept(w), []);
});

test('the true page sizes of a streamed document are not reading', async () => {
    const w = await openReader({ pages: 160, ownPlace: place(100), daemon: { row: { value: place(120), ts: 2000 } } });
    await w.run(1000);
    w.resolvePageSizes(complete(w, 1050));
    await w.run(1500);
    assert.deepEqual(kept(w), []);
});

test('one step back undoes a selection or search that scrolled far', async () => {
    const w = await openReader({ pages: 160 });
    await w.run(600);
    w.model.scrollBy(50000, true);           // what 50e with a selection and n do
    await w.run(1000);
    assert.equal(w.root.scrollTop, 50000);
    assert.equal(w.navigation.back()?.page, 1);
    assert.equal(w.navigation.back(), null, 'no place on the way was recorded');
});

test('the last page is the current one when the reader went there', async () => {
    const w = await openReader({ pages: 20, height: 300 });
    const seen = [];
    w.document.addEventListener('pdf2html-page-change', (e) => seen.push(e.detail.page));
    w.navigation.gotoPage(20);
    await w.run(400);
    assert.deepEqual(w.navigation.setMark('a'), { letter: 'a', page: 20 });
    assert.equal(seen.at(-1), 20, 'the counter agrees');
    const turned = [];
    for (const step of [-1, -1, -1, 1]) { w.navigation.stepPage(step); await w.run(100); turned.push(seen.at(-1)); }
    assert.deepEqual(turned, [19, 18, 17, 18], 'page turns go on from there');
    w.navigation.gotoPage(20);
    await w.run(400);
    w.scrollTo(w.root.scrollTop - 300);
    await w.run(400);
    assert.equal(w.navigation.page(), 17, 'a scroll goes by what is on screen again');
});

test('a later choice at the same height, or a scroll away, ends what the page before it was', async () => {
    const w = await openReader({ pages: 20, height: 300, outline: [{ label: 'Eighteen', page: 18, y: 0 }, { label: 'Twenty', page: 20, y: 0 }] });
    const go = async (to) => { to(); await w.run(400); };
    await go(() => w.navigation.gotoPage(20));
    const end = w.root.scrollTop;
    await go(() => w.navigation.gotoEntry(w.navigation.entries()[0]));
    assert.equal(w.root.scrollTop, end, 'the document ends before either page reaches the top');
    assert.deepEqual(w.navigation.setMark('a'), { letter: 'a', page: 18 });
    assert.deepEqual([w.navigation.page(), w.navigation.place().page], [18, 18]);

    await go(() => w.navigation.gotoPage(20));
    assert.equal(w.navigation.page(), 20);
    await go(() => w.scrollTo(end - 900));
    await go(() => w.scrollTo(end));
    assert.equal(w.navigation.page(), 18, 'back at the same height by a scroll');
});

test('⌘Z and ⌘⇧Z keep the page a place near the end was asked for', async () => {
    const w = await openReader({ pages: 20, height: 300 });
    const go = async (to) => { to(); await w.run(400); return w.navigation.page(); };
    await go(() => w.navigation.gotoPage(5));
    await go(() => w.navigation.gotoPage(20));
    assert.equal(await go(() => w.navigation.back()), 5);
    assert.equal(await go(() => w.navigation.forward()), 20);
    assert.deepEqual(w.navigation.setMark('a'), { letter: 'a', page: 20 });
    assert.equal(await go(() => w.scrollTo(w.root.scrollTop - 900)), 15);
});

for (const page of [19, 20]) {
    const away = { ':5': (w) => w.navigation.gotoPage(5), 'gg': (w) => w.scrollTo(0) };
    for (const [name, leave] of Object.entries(away)) {
        test(`⌘Z after ${name} returns to page ${page}, which cannot reach the top`, async () => {
            const w = await openReader({ pages: 20, height: 300 });
            const go = async (to) => { to(); await w.run(400); return w.navigation.page(); };
            await go(() => w.navigation.gotoPage(page));
            const top = w.root.scrollTop;
            await go(() => leave(w));
            assert.equal(await go(() => w.navigation.back()), page);
            assert.equal(w.root.scrollTop, top);
            assert.deepEqual([w.navigation.place().page, w.navigation.setMark('a').page], [page, page]);
        });
    }
}

test('a page whose early image failed is asked for again on arrival', async () => {
    const w = await openReader({ pages: 160 });
    await w.run(500);
    const page = w.model.page(57);
    w.model.hintPage(page);                  // while :57 is being typed
    await w.frame();
    w.deliver(false, (src) => src.includes('/p/57/'));
    await w.frame();
    w.navigation.gotoPage(57);
    w.model.hintPage(null);
    await w.run(200);
    assert.equal(page.dataset.pdf2htmlRasterState, 'ready');
});

runTests(tests);
