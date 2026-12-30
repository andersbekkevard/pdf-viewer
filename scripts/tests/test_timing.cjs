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

runTests(tests);
