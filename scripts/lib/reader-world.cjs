'use strict';
// A reader without a browser, for scripts/tests: pages under one another in a
// scroller, a clock that moves only when a test says so, scroll events once a
// frame, page images that arrive when a test says so. The overlay's own
// modules run on it unchanged.
const fs = require('node:fs');
const path = require('node:path');

const ASSETS = path.resolve(__dirname, '../../assets');
const loaded = new Map();
function load(name) {
    if (!loaded.has(name)) {
        const source = fs.readFileSync(path.join(ASSETS, name + '.js'), 'utf8');
        loaded.set(name, import('data:text/javascript;base64,' + Buffer.from(source).toString('base64')));
    }
    return loaded.get(name);
}

let now = 1e6, timers = [];
Date.now = () => now;
globalThis.setTimeout = (run, ms = 0) => { const timer = { at: now + ms, run }; timers.push(timer); return timer; };
globalThis.clearTimeout = (timer) => { timers = timers.filter((t) => t !== timer); };
const idle = () => new Promise((resolve) => setImmediate(resolve));

function element(props = {}) {
    const attributes = new Map(), classes = new Set(), style = {
        getPropertyValue: (name) => style[name] || '', setProperty: (name, value) => { style[name] = value; },
    };
    return Object.assign(new EventTarget(), {
        style, dataset: {},
        classList: { contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (...cs) => cs.forEach((c) => classes.delete(c)),
            toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); } },
        get attributes() { return [...attributes].map(([name, value]) => ({ name, value })); },
        getAttribute: (name) => attributes.has(name) ? attributes.get(name) : null,
        hasAttribute: (name) => attributes.has(name),
        setAttribute: (name, value) => attributes.set(name, String(value)),
        removeAttribute: (name) => attributes.delete(name),
        querySelector: () => null, querySelectorAll: () => [],
    }, props);
}

// pages, height, width, gap: the document in its own pixels. outline:
// [{label, page, y}]. saved: this browser's copy of the document's state.
// daemon: {row, after}: the position the daemon answers with, and when (ms).
// ownPlace: where this tab was before it was loaded again. hidden: a tab
// opened in the background, which gets no animation frames until show().
async function openReader({ pages: count = 60, height = 1000, width = 600, gap = 0, outline = [],
    zoom = '1', saved = {}, daemon = {}, ownPlace = null, hidden = false, beforeMount } = {}) {
    timers = [];
    const [{ createDocumentModel }, { createZoom }, { createNavigation }, { createDocumentState }] = await Promise.all(
        ['overlay-document', 'overlay-zoom', 'overlay-navigation', 'overlay-state'].map(load));

    const bubble = (node, event) => document.dispatchEvent(Object.defineProperty(event, 'target', { value: node }));
    const images = [];         // every image asked for, oldest first
    function raster(page) {
        const img = element({ replaceWith(next) { page.img = next; } });
        img.setAttribute('data-reader-raster', `/r/h/p/${page.number}/`);
        return img;
    }
    class Image {
        constructor() {
            Object.defineProperties(this, Object.getOwnPropertyDescriptors(element()));
            this.matches = (selector) => selector === '.pf img.bi' && pages.some((page) => page.img === this);
            this.dispatchEvent = (event) => bubble(this, event);
            this.getBoundingClientRect = () => pages.find((page) => page.img === this).getBoundingClientRect();
            this.replaceWith = (next) => { pages.find((page) => page.img === this).img = next; };
            images.push(this);
        }
        get src() { return this.getAttribute('src') || ''; }
        set src(url) { this.setAttribute('src', url); }
        decode() { return new Promise((ok, fail) => { this.settle = (good) => { this.settle = null; if (good) ok(); else fail(new Error('image')); }; }); }
    }

    const box = { width: 1000, height: 900 };
    const root = element({ clientLeft: 0, clientTop: 0, scrollTop: 0, scrollLeft: 0 });
    const scale = () => parseFloat(root.style.getPropertyValue('--pdf2html-zoom')) || 1;
    const pages = Array.from({ length: count }, (_, i) => {
        const page = element({ number: i + 1, id: 'pf' + (i + 1).toString(16), nodeType: 1 });
        page.style.width = width + 'px';
        page.style.height = height + 'px';
        page.img = raster(page);
        page.querySelector = (selector) => selector.startsWith('img') ? page.img : null;
        page.dispatchEvent = (event) => bubble(page, event);
        page.getBoundingClientRect = () => {
            const z = scale(), w = parseFloat(page.style.width) * z, h = parseFloat(page.style.height) * z;
            let top = -root.scrollTop;
            for (let k = 0; k < i; k++) top += parseFloat(pages[k].style.height) * z + gap;
            const left = Math.max(0, (box.width - w) / 2) - root.scrollLeft;
            return { top, left, width: w, height: h, bottom: top + h, right: left + w };
        };
        return page;
    });
    const content = () => {
        const last = pages[count - 1].getBoundingClientRect();
        return { height: last.bottom + root.scrollTop, width: Math.max(box.width, last.width) };
    };
    Object.defineProperties(root, {
        clientHeight: { get: () => box.height }, clientWidth: { get: () => box.width },
        scrollHeight: { get: () => content().height },
    });
    root.getBoundingClientRect = () => ({ top: 0, left: 0, right: box.width, bottom: box.height, width: box.width, height: box.height });
    root.querySelectorAll = () => pages;
    root.scrollTo = ({ top, left }) => {
        const size = content();
        root.scrollTop = Math.max(0, Math.min(size.height - box.height, top));
        if (left !== undefined) root.scrollLeft = Math.max(0, Math.min(size.width - box.width, left));
    };

    const links = outline.map((entry) => {
        const link = element({ textContent: entry.label });
        link.setAttribute('href', '#pf' + entry.page.toString(16));
        if (entry.y !== undefined) link.setAttribute('data-reader-dest', JSON.stringify([entry.page, 'XYZ', 0, entry.y, null]));
        return link;
    });
    const document = element({
        hidden, visibilityState: hidden ? 'hidden' : 'visible', documentElement: element(), body: element(),
        getElementById: (id) => id === 'page-container' ? root : id === 'outline' ? element({ querySelectorAll: () => links })
            : pages.find((page) => page.id === id) || null,
        createElement: () => element(),
    });
    let frames = [];
    const requestAnimationFrame = (run) => frames.push(run);
    const window = element({
        document, Image, Event, IntersectionObserver: class { observe() {} unobserve() {} }, AbortController,
        devicePixelRatio: 1, innerWidth: box.width, innerHeight: box.height, location: { hash: '' }, performance: { now: () => now },
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: () => 0, clearInterval() {},
        requestAnimationFrame,
    });

    const store = new Map(Object.entries({ zoom, ...saved }).map(([key, value]) => ['pdf2html-' + key + ':h', typeof value === 'string' ? value : JSON.stringify(value)]));
    const storage = { getItem: (k) => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
    const sent = [];           // what the daemon was asked to keep: {key, value, ts}
    function fetch(url, init = {}) {
        if (init.method === 'PUT') {
            const row = { key: url.split('/').pop(), ...JSON.parse(init.body) };
            sent.push(row);
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(row) });
        }
        const body = url === '/openapi.json' ? { paths: { '/entry/{hash_}/state': {} } } : daemon.row ? { position: daemon.row } : {};
        return new Promise((resolve) => globalThis.setTimeout(() => resolve({ ok: true, status: 200, json: () => Promise.resolve(body) }),
            url === '/openapi.json' ? 0 : daemon.after || 0));
    }

    const base = { document, window, requestAnimationFrame, daemon: undefined };
    const entryHash = () => 'h';
    const documentState = createDocumentState({ fetch, storage, window, entryHash });
    const model = createDocumentModel(base);
    const zoomer = createZoom({ ...base, storage, documentState, entryHash, documentModel: model, notify() {} });
    const navigation = createNavigation({ ...base, location: { hash: '', pathname: '/', search: '' }, history: { replaceState() {} },
        documentState, entryHash, documentModel: model, ownPlace });

    const world = {
        document, window, root, pages, box, images, sent, model, navigation, documentState, zoom: zoomer,
        now: () => now,
        // One frame: due timers, then scroll events, then animation frames.
        async frame(ms = 17) {
            now += ms;
            for (const timer of timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)) {
                if (!timers.includes(timer)) continue;
                timers = timers.filter((t) => t !== timer);
                timer.run();
                await idle();
            }
            if (root.scrollTop !== world.seenTop || root.scrollLeft !== world.seenLeft) {
                world.seenTop = root.scrollTop;
                world.seenLeft = root.scrollLeft;
                root.dispatchEvent(new Event('scroll'));
            }
            const due = document.hidden ? [] : frames;
            if (due.length) frames = [];
            due.forEach((run) => run(now));
            await idle();
        },
        // Until `ms` have gone by; page images keep arriving unless held.
        async run(ms, { hold = false } = {}) {
            for (const end = now + ms; now < end;) {
                if (!hold) world.deliver();
                await world.frame();
            }
        },
        waiting: () => images.filter((image) => image.settle && image.src),
        deliver(good = true, which = () => true) {
            for (const image of world.waiting().filter((i) => which(i.src))) {
                const wide = Number(/\/(\d+)\.png$/.exec(image.src)[1]);
                image.naturalWidth = good ? wide : 0;
                image.naturalHeight = Math.ceil(wide * height / width) + 1;
                image.complete = true;
                image.settle(good);
            }
        },
        // A scroll the overlay did not make: Vimium's gg and G, the wheel.
        scrollTo(top, left) { root.scrollTo({ top, left }); },
        show() {
            document.hidden = false;
            document.visibilityState = 'visible';
            document.dispatchEvent(new Event('visibilitychange'));
        },
        resize(next) {
            Object.assign(box, next);
            window.innerWidth = box.width;
            window.dispatchEvent(new Event('resize'));
        },
        opened: now, seenTop: 0, seenLeft: 0,
    };
    if (beforeMount) beforeMount(world);
    zoomer.mount();
    navigation.init();
    world.resolvePageSizes = model.mountRasterLifecycle();
    return world;
}

// Runs the tests one after another; a failure does not hide the next.
async function runTests(tests) {
    let failed = 0;
    for (const [name, test] of tests) {
        try { await test(); console.log('PASS: ' + name); } catch (error) { failed++; console.error('FAIL: ' + name + '\n' + error.stack.replace(/data:[^:]*/g, 'module')); }
    }
    if (failed) process.exitCode = 1;
}

module.exports = { openReader, runTests };
