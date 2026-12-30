'use strict';
// Reader raster scheduling (assets/overlay-document.js, mountReaderRasters)
// against a fake DOM: request order, the request cap, decode-before-swap,
// zoom debounce and cancellation, release far from the viewport, retries.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

async function main(embedded = false, preload = false) {
    const src = fs.readFileSync(path.resolve(__dirname, '../../assets/overlay-document.js'), 'utf8');
    const { createDocumentModel } = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
    const keys = fs.readFileSync(path.resolve(__dirname, '../../assets/overlay-zoom.js'), 'utf8');
    const { registerZoomKeys } = await import('data:text/javascript;base64,' + Buffer.from(keys).toString('base64'));

    let now = 1000;
    Date.now = () => now;
    const timers = [];
    const flush = () => new Promise((r) => setImmediate(r));
    async function advance(ms) {
        now += ms;
        for (const t of timers.splice(0).sort((a, b) => a.at - b.at)) {
            if (t.at <= now) t.fn(); else timers.push(t);
        }
        await flush();
    }

    const images = [];   // every off-screen Image the lifecycle made
    class FakeImage {
        constructor() {
            const node = el({});
            delete node.removeAttribute;
            Object.defineProperties(this, Object.getOwnPropertyDescriptors(node));
            images.push(this);
        }
        dispatchEvent(e) {
            assert.equal(e.type, 'pdf2html-raster-ready');
            assert(this.settled && this.naturalWidth > 1);
        }
        set src(v) { this.attrs.src = v; }
        get src() { return this.attrs.src; }
        removeAttribute(k) { delete this.attrs[k]; if (this.reject) this.reject(new Error('aborted')); }
        decode() { return new Promise((res, rej) => { this.resolve = res; this.reject = rej; }); }
        get pending() { return 'src' in this.attrs && !!this.resolve && !this.settled; }
        finish(ok = true, width = Number(this.src?.match(/\/(\d+)\.png$/)?.[1])) {
            this.settled = true;
            this.naturalWidth = ok ? width : 0;
            this.naturalHeight = Math.ceil(width * 1.5);
            ok ? this.resolve() : this.reject(new Error('bad'));
        }
    }
    const pending = () => images.filter((i) => i.pending);
    const source = (src) => src && src.replace(/^blob:/, "");
    const urls = () => pending().map((i) => source(i.src));

    function attrList(attrs) { return Object.entries(attrs).map(([name, value]) => ({ name, value })); }
    function el(attrs) {
        return {
            attrs, style: {},
            get attributes() { return attrList(this.attrs); },
            replaceWith(image) {
                assert(isPlaceholder(image) || (image.src && image.settled), 'only use the placeholder or a decoded image');
                const frame = frames.find(f => f.img === this);
                frame.img = image;
            },
            getBoundingClientRect() {
                const layoutZoom = Number(zoom) * (Number(this.style.zoom) || 1);
                return { width: parseFloat(this.style.width) * layoutZoom, height: parseFloat(this.style.height) * layoutZoom };
            },
            getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
            hasAttribute(k) { return k in this.attrs; }, setAttribute(k, v) { this.attrs[k] = String(v); },
            removeAttribute(k) { delete this.attrs[k]; },
        };
    }
    const frames = Array.from({ length: 40 }, (_, i) => {
        const img = el({ 'data-reader-raster': `/r/h/p/${i + 1}/`, 'data-pdf2html-src': `/r/h/p/${i + 1}/1200.png` });
        return {
            id: 'pf' + (i + 1).toString(16), img, dataset: {}, style: { width: '600px', height: '900px' },
            // Laid out 1000 px apart; the scroller box below starts empty so the
            // mount-time kick finds nothing and the observers drive this test.
            getBoundingClientRect: () => ({ left: 0, top: i * 1000, bottom: i * 1000 + 990, width: 600, height: 900 }),
            querySelector(sel) { return sel.startsWith('img.bi') ? this.img : null; },
            dispatchEvent(e) { assert.equal(e.type, 'pdf2html-raster-failed'); },
        };
    });
    let zoom = '1';
    const classes = new Set();
    const root = {
        classList: { contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name) },
        style: { getPropertyValue: () => zoom }, querySelectorAll: () => frames, addEventListener() {},
        getBoundingClientRect: () => ({ top: -5000, bottom: -4000 }),
    };
    const html = el({ 'data-pdf2html-representation': 'raster-v1' });
    html.dataset = { readerText: 'loading' };
    const listeners = {};
    const document = {
        documentElement: html, getElementById: () => root,
        addEventListener(t, fn) {
            const previous = listeners[t];
            listeners[t] = e => { previous?.(e); fn(e); };
        },
    };
    const observers = [];
    const window = {
        devicePixelRatio: 2, Image: FakeImage, Event,
        setTimeout: (fn, ms) => { const t = { fn, at: now + ms }; timers.push(t); return t; },
        clearTimeout: (t) => { t.fn = () => {}; },
        addEventListener: () => {},
        IntersectionObserver: class {
            constructor(cb, opts) { this.cb = cb; this.margin = opts.rootMargin; this.seen = new Set(); observers.push(this); }
            observe() {}
        },
    };
    const released = [];
    let delayTransport = false;
    const delayed = [];
    const daemon = embedded ? {
        embedded: true,
        image: (url) => delayTransport ? new Promise(resolve => delayed.push({ url, resolve })) : Promise.resolve('blob:' + url),
        release: (src) => { assert(src.startsWith('blob:')); released.push(src); },
    } : undefined;
    window.AbortController = AbortController;
    const model = createDocumentModel({ document, window, daemon, requestAnimationFrame() {} });
    model.mountRasterLifecycle();
    const steps = [];
    registerZoomKeys(document, { finishStep: model.finishZoom, isAuto: () => false, scaleBy: n => steps.push(n) });
    for (const [key, code] of [['+', 'Minus'], ['-', 'Slash'], ['-', 'Equal'], ['=', 'Equal'], ['−', 'Equal']]) {
        listeners.keydown({ key, code, metaKey: true, preventDefault() {}, stopPropagation() {} });
    }
    assert.deepEqual(steps, [1/.9,.9,.9,1/.9,.9]);
    listeners.keydown({ key: '?', code: 'Minus', metaKey: true });
    listeners.keydown({ key: 'Dead', code: 'Equal', ctrlKey: true });
    assert.equal(observers.length, 3, 'visible, near and keep observers');
    const [visibleObs, nearObs, keepObs] = observers;
    // Put pages [a, b) on screen, [a-n, b+n) near, [a-k, b+k) kept.
    async function view(a, b, n = 1, k = 3) {
        root.getBoundingClientRect = () => ({ top: a*1000, bottom: b*1000-1 });
        for (const [obs, lo, hi] of [[keepObs, a - k, b + k], [nearObs, a - n, b + n], [visibleObs, a, b]]) {
            const changes = [];
            frames.forEach((f, i) => {
                const on = i >= lo && i < hi;
                if (on !== obs.seen.has(f)) { changes.push({ target: f, isIntersecting: on }); on ? obs.seen.add(f) : obs.seen.delete(f); }
            });
            if (changes.length) obs.cb(changes);
        }
        await flush();
    }
    const state = (i) => frames[i].dataset.pdf2htmlRasterState;
    function changeZoom(next, done = ok => assert(ok), interactive = false) {
        model.changeZoom(() => {
            const previous = zoom;
            zoom = next;
            return () => { zoom = previous; };
        }, done, interactive);
    }
    // A page without a raster holds the transparent placeholder, never no source.
    const isPlaceholder = (img) => /^data:image\/gif;/.test(img.getAttribute('src') || '');
    assert(frames.every((f) => isPlaceholder(f.img)), 'every page starts on the placeholder');
    if (preload) {
        // A prepared first image is already crossing the bridge. The other
        // visible page still starts, but neither neighbor should compete.
        const first = new FakeImage();
        first.src = 'blob:/r/h/p/10/1200.png';
        const initial = { image: first, decoded: first.decode().then(() => true), abort: new AbortController() };
        daemon.takeImage = url => source(first.src) === url ? initial : null;
        await view(9, 11);
        assert.deepEqual(urls().sort(), ['/r/h/p/10/1200.png', '/r/h/p/11/1200.png']);
        first.finish();
        await flush();
        assert.equal(state(9), 'ready');
        assert.deepEqual(urls().sort(), ['/r/h/p/11/1200.png', '/r/h/p/12/1200.png', '/r/h/p/9/1200.png']);
        console.log('PASS: visible pages load together, neighbors follow the landing image');
        return;
    }

    // Open on pages 10-11 (indices 9, 10); near adds 8 and 11.
    await view(9, 11);
    assert.deepEqual(urls().slice(0, 2).sort(), ['/r/h/p/10/1200.png', '/r/h/p/11/1200.png'], 'pages on screen go first');
    assert.equal(pending().length, 3, 'at most three requests at once');
    assert.equal(state(9), 'loading');
    assert(isPlaceholder(frames[9].img), 'nothing is shown before the full-width image has decoded');
    pending().forEach((i) => i.finish());
    await flush();
    assert.equal(source(frames[9].img.getAttribute('src')), '/r/h/p/10/1200.png');
    assert.equal(state(9), 'ready');
    assert.equal(urls().length, 1, 'the fourth near page follows when a slot frees');
    model.prepareZoom(1.1);
    document.hidden = true;
    listeners.visibilitychange();
    document.hidden = false;
    pending().forEach((i) => i.finish());
    await flush();
    assert.equal(urls().length, 0, 'hiding the tab clears a deferred zoom preview');

    assert.equal(source(frames[9].img.getAttribute('src')), '/r/h/p/10/1200.png');
    // An isolated step starts immediately. Repeats cancel that leading width
    // and debounce the remaining burst; no stale image is scaled up.
    const before = images.length;
    for (const z of ['1.1', '1.2', '1.3']) {
        changeZoom(z);
        await advance(60);
    }
    assert.equal(images.length, before + 2, 'only the two visible pages request the leading zoom width');
    assert(images.slice(before).every((i) => !('src' in i.attrs)), 'repeats abort the leading width');
    assert.equal(zoom, '1', 'the old layout stays in place while the new pixels are outstanding');
    assert.equal(source(frames[9].img.src), '/r/h/p/10/1200.png');
    assert.equal(state(9), 'ready');
    await advance(130);
    assert.deepEqual(urls().slice(0, 2).sort(), ['/r/h/p/10/1560.png', '/r/h/p/11/1560.png']);
    // Another zoom step cancels the requests for the width just left.
    const stale = pending();
    changeZoom('1.4');
    await flush();
    assert(stale.every((i) => !('src' in i.attrs)), 'stale-width requests are aborted at once');
    await advance(130);
    assert(urls().every((u) => u.endsWith('/1680.png')));
    pending()[0].finish();
    await flush();
    assert.equal(zoom, '1', 'one finished page cannot leave a mixed-size frame');
    assert.equal(source(frames[9].img.src), '/r/h/p/10/1200.png');
    pending().forEach((i) => i.finish());
    await flush();
    assert.equal(zoom, '1.4');
    await advance(80);
    pending().forEach((i) => i.finish());
    await flush();
    assert.equal(source(frames[9].img.getAttribute('src')), '/r/h/p/10/1680.png');

    // A hint is a cancellable request, never a navigation. Changing it
    // releases the earlier offscreen page, including a late successful decode.
    model.hintPage(frames[26]);
    await flush();
    assert.deepEqual(urls(), ['/r/h/p/27/1680.png']);
    const hinted = pending()[0];
    model.hintPage(frames[32]);
    await flush();
    hinted.finish(true, 1680);
    await flush();
    assert.deepEqual(urls(), ['/r/h/p/33/1680.png']);
    assert(isPlaceholder(frames[26].img));
    pending()[0].finish();
    await flush();
    assert(!isPlaceholder(frames[32].img));
    assert.equal(state(9), 'ready');
    await advance(1501);
    assert(isPlaceholder(frames[32].img), 'uncommitted hint expires');

    // At this size two extra decoded pages would exceed eight megapixels.
    assert(!classes.has('pdf2html-zoom-prepared'), 'long documents open with one content-visibility boundary');
    model.prepareZoom(1.5);
    await flush();
    assert(classes.has('pdf2html-zoom-prepared'), 'prepare offscreen contents once the reader is idle');
    assert.deepEqual(urls(), ['/r/h/p/10/1800.png']);
    pending()[0].finish();
    await flush();
    assert.equal(source(frames[9].img.getAttribute('src')), '/r/h/p/10/1680.png',
        'preparing a zoom leaves the displayed width intact');
    document.hidden = true;
    listeners.visibilitychange();
    model.prepareZoom(1.5);
    await flush();
    assert.deepEqual(urls(), [], 'no speculative requests in a hidden tab');
    if (embedded) assert(released.includes('blob:/r/h/p/10/1800.png'));
    document.hidden = false;

    // Far jump: everything near the old place is released, the target goes first.
    await view(29, 30);
    assert.equal(urls()[0], '/r/h/p/30/1680.png');
    assert(isPlaceholder(frames[9].img), 'rasters far from the viewport are released to the placeholder');
    assert.equal(state(9), 'unloaded');
    // A late completion of a cancelled request cannot revive a released page.
    stale.forEach((i) => i.finish());
    await flush();
    assert(isPlaceholder(frames[9].img));

    // The daemon used to clamp wide renders while returning the requested URL.
    // Detect the actual bitmap dimensions independently of the URL.
    pending().find((i) => source(i.src) === '/r/h/p/30/1680.png').finish(true, 1000);
    await flush();
    assert.equal(state(29), 'error');
    assert(!urls().includes('/r/h/p/30/1680.png'), 'no retry loop');
    assert(isPlaceholder(frames[29].img), 'an undersized response never paints');
    await view(2, 3);
    await view(29, 30);
    assert(urls().includes('/r/h/p/30/1680.png'), 're-entry retries');

    if (embedded) {
        assert(released.includes('blob:/r/h/p/10/1680.png'), 'released page revokes its blob');
        assert(released.includes('blob:/r/h/p/30/1680.png'), 'failed decode revokes its blob');
        delayTransport = true;
        await view(15, 16);
        assert(delayed.length > 0, 'transport response held until after cancellation');
        delayTransport = false;
        await view(35, 36);
        for (const job of delayed) job.resolve('blob:' + job.url);
        await flush();
        assert(delayed.every(job => released.includes('blob:' + job.url)), 'late cancelled transport responses are revoked');
        assert(isPlaceholder(frames[15].img), 'late blob cannot revive a released page');
    }
    await view(19, 20);
    for (let cycle = 0; cycle < 3 && pending().length; ++cycle) {
        pending().forEach(i => i.finish());
        await flush();
    }
    assert.equal(pending().length, 0);
    model.prepareZoom(1.5);
    await flush();
    assert.deepEqual(urls(), ['/r/h/p/20/1800.png']);
    pending()[0].finish();
    await flush();
    changeZoom('1.5');
    assert.equal(source(frames[19].img.getAttribute('src')), '/r/h/p/20/1800.png');
    await flush();
    assert(!urls().includes('/r/h/p/20/1800.png'), 'uses the prepared image exactly once');
    changeZoom('1.6');
    await flush();
    listeners.keyup({ code: 'KeyD' });
    await flush();
    assert.equal(pending().length, 0, 'unrelated keyup keeps the repeated zoom debounce');
    listeners.keyup({ code: 'Equal' });
    await flush();
    assert(urls().includes('/r/h/p/20/1920.png'), 'releasing zoom starts the final render now');
    // The auto-fit idle timer can fire while neighbors are still decoding.
    model.prepareZoom(1.7);
    await flush();
    assert(!urls().includes('/r/h/p/20/2040.png'), 'preview waits behind foreground work');
    pending().forEach(i => i.finish());
    await flush();
    assert.deepEqual(urls(), ['/r/h/p/20/2040.png'], 'start the preview when the queue drains');
    await advance(300);
    const preparing = pending()[0];
    assert.equal(source(preparing.src), '/r/h/p/20/2040.png');
    changeZoom('1.7');
    await flush();
    assert(pending().includes(preparing), 'zoom keeps an in-flight preview at the exact requested size');
    assert.equal(urls().filter(u => u === '/r/h/p/20/2040.png').length, 1);
    preparing.finish();
    await flush();
    assert.equal(state(19), 'ready');
    assert.equal(source(frames[19].img.getAttribute('src')), '/r/h/p/20/2040.png');
    const large = frames[19].img;
    const beforeReset = images.length;
    changeZoom('1.6');
    assert.equal(source(frames[19].img.getAttribute('src')), '/r/h/p/20/1920.png');
    assert.equal(state(19), 'ready', 'returning to an exact decoded size is synchronous');
    assert.equal(images.length, beforeReset, 'no new image needed for the return');
    assert(large.getAttribute('src'), 'detached return image still has pixels');
    assert(!frames.some(f => f.img === large), 'the old size is never stretched in a page');
    document.hidden = true;
    listeners.visibilitychange();
    assert(!large.getAttribute('src'), 'hidden documents release return surfaces');
    if (embedded) assert(released.includes('blob:/r/h/p/20/2040.png'), 'return blob released on hide');
    document.hidden = false;
    await advance(300);
    let failure;
    changeZoom('1.7', ok => { failure = !ok; });
    await flush();
    assert(urls().includes('/r/h/p/20/2040.png'), 'reopening after hide must fetch the dropped size');
    assert.equal(source(frames[19].img.src), '/r/h/p/20/1920.png', 'the old pixels stay visible');
    pending().find(i => source(i.src) === '/r/h/p/20/2040.png').finish(true, 1000);
    await flush();
    assert.equal(failure, true, 'an undersized response reports failure');
    assert.equal(zoom, '1.6');
    assert.equal(state(19), 'ready');
    assert.equal(source(frames[19].img.src), '/r/h/p/20/1920.png', 'a failed zoom preserves its last sharp page');
    await advance(300);
    failure = false;
    changeZoom('1.5', ok => { failure = !ok; }, true);
    listeners.keyup({ key: '-', code: 'Slash' });
    assert.equal(zoom, '1.5', 'keyboard zoom moves before a reply');
    assert(classes.has('pdf2html-zoom-moving'));
    await flush();
    assert.equal(source(frames[19].img.src), '/r/h/p/20/1920.png', 'no white flash while waiting');
    pending().find(i => source(i.src) === '/r/h/p/20/1800.png').finish(false);
    await flush();
    assert.equal(failure, true);
    assert.equal(zoom, '1.6', 'failed interactive step returns to the last sharp size');
    assert(!classes.has('pdf2html-zoom-moving'));
    if (embedded) {
        // Two rows of three visible tiles. Delay both transport and decode
        // to exercise the intervals that a fast loopback server can hide.
        root.getBoundingClientRect = () => ({ top: 19000, bottom: 19989, left: 0, right: 1320 });
        delayed.length = 0;
        delayTransport = true;
        await advance(300);
        changeZoom('3.5', () => assert.fail('a superseded batch cannot finish'), 'pinch');
        await advance(40);
        assert.equal(delayed.length, 3);
        assert(delayed.every(({ url }) => url.includes('/4200/tile/')));
        for (let i = 0; i < 3; i++) {
            delayed[i].resolve('blob:' + delayed[i].url);
            await flush();
            assert.equal(delayed.length, 4 + i, 'one completed transfer frees one slot before decode');
        }
        assert.equal(pending().filter(i => i.src.includes('/tile/')).length, 3);
        assert.equal(source(frames[19].img.src), '/r/h/p/20/1920.png');
        delayTransport = false;
        changeZoom('1.6', ok => assert(ok), 'pinch');
        for (const job of delayed.slice(3)) job.resolve('blob:' + job.url);
        await flush();
        assert(delayed.every(job => released.filter(s => s === 'blob:' + job.url).length === 1),
            'both late transfers and pending decodes release their blobs once');
        assert(!classes.has('pdf2html-zoom-moving'));
        assert.equal(state(19), 'ready');
        assert.equal(source(frames[19].img.src), '/r/h/p/20/1920.png');
    }
    console.log((embedded ? 'blob transport: ' : '') + 'PASS: on-screen first, request cap, decode before swap, zoom debounce and cancellation, release, retry');
}
main().then(() => main(true)).then(() => main(true, true)).catch((e) => { console.error(e); process.exitCode = 1; });
