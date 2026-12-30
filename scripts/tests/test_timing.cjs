'use strict';
// Load times and failures as the page reports them (assets/overlay-timing.js),
// with the real raster lifecycle on a page without a browser.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openReader, runTests } = require('../lib/reader-world.cjs');

// Opens a document with the timing on it; `posts` holds each report sent.
async function timed(options) {
    const posts = globalThis.timingPosts = [];
    const source = fs.readFileSync(path.resolve(__dirname, '../../assets/overlay-timing.js'), 'utf8')
        .replace(/^import .*$/m, 'const daemon = { post: (url, body) => globalThis.timingPosts.push(JSON.parse(body)) };');
    const { mountTiming } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    const w = await openReader({ ...options, beforeMount(world) {
        Object.assign(globalThis, { document: world.document, innerHeight: world.window.innerHeight,
            requestAnimationFrame: world.window.requestAnimationFrame, addEventListener() {},
            MutationObserver: class { observe() {} disconnect() {} } });
        world.document.querySelectorAll = () => world.pages.map((page) => page.img);
        Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => world.now() - world.opened } });
        world.document.documentElement.dataset.readerText = 'complete';
        mountTiming('abcdef');
    } });
    return { w, posts, last: () => posts.at(-1) };
}

const tests = [];
const test = (name, run) => tests.push([name, run]);

test('a page image that fails is counted', async () => {
    const { w, last } = await timed();
    w.deliver(false, (src) => src.includes('/p/1/'));
    await w.run(200);
    assert.equal(last()?.raster_failures, 1);
});

test('the first page is timed from the open to its picture', async () => {
    const { w, last } = await timed();
    await w.run(300);
    assert(last().first_page_ms > 0 && last().first_page_ms < 200, JSON.stringify(last()));
});
test('a tab opened in the background reports no time and no timeout for its first page', async () => {
    const { w, posts } = await timed({ hidden: true });
    await w.run(100);
    await w.frame(600000);
    w.show();
    await w.run(200);
    assert(posts.every((sent) => sent.first_page_ms === null), JSON.stringify(posts));
    assert.equal(posts.at(-1)?.timeouts || 0, 0);
});

runTests(tests);
