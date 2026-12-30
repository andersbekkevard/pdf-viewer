// Late text for reader shells (daemon/reader.py).
//
// The first open of a reader document gets every page frame but text for
// only a few pages; the root then carries `data-reader-text="loading"`, the
// range URL (`data-reader-text-src`) and its size in pages
// (`data-reader-text-range`), and each frame still without text carries
// `data-reader-pending`. This module fetches the missing ranges,
// `<src><k>.json` → {first, pages: [markup…], failed: [page…]}, and appends each page's
// markup to its `.pc`, after the raster, as the complete shell has it.
//
// Order: ranges holding a visible page, then ranges someone waits for
// (`whenLoaded`), then outward from the current page, forward first. A
// visible range that is not yet loading starts even when the regular slots
// are busy, so a jump or a resumed position gets its text first.
//
// Inserting into a frame never moves the scroll position: frames have their
// size inline and text lines are absolutely positioned inside them. After an
// insert, `pdf2html-text-ready` names the pages, so text fitting can run;
// when every range has arrived (or failed) the root becomes
// `data-reader-text="complete"`. A failed range is asked for again while one
// of its pages is on screen.
export function createReaderText(core) {
    var document = core.document;
    var window = core.window;
    var fetch = core.fetch;
    var documentModel = core.documentModel;
    var navigation = core.navigation;

    // Leave room for a newly visible range and a page image. With five
    // regular requests the first jump can occupy the last connection to
    // the daemon, leaving a second jump waiting behind offscreen text.
    var SLOTS = 4;
    var RETRIES = 3;
    var AGAIN_MS = 2000;      // before a failed range on screen is tried again

    var src = null;
    var size = 0;
    var ranges = new Map();   // range index → { pages, state, tries }
    var lost = [];            // pages whose text the daemon could not read
    var inFlight = 0;
    var waiters = [];
    var finished = false;     // every range has arrived
    var settledAll = false;   // every range has arrived or failed
    var started = false;
    var onScreen = null;

    // The positioned text never moves the page frames. Keep just their
    // identities until the view changes, so the next network response
    // needn't flush layout for the preceding batch of offscreen lines.
    function visibleFrames() {
        if (!onScreen) onScreen = documentModel.visiblePages();
        return onScreen;
    }
    function viewChanged() {
        onScreen = null;
        tryAgain();
        pump();
    }
    function tryAgain() {
        visibleRanges(visibleFrames()).forEach(function (k) {
            var range = ranges.get(k);
            if (range && range.state === 'failed' && !range.resting) range.state = 'pending';
        });
    }

    function root() { return document.documentElement; }
    function rangeOf(pageNum) { return Math.floor((pageNum - 1) / size); }

    // Resolves when pages [from, to) all have text or have failed, with the
    // page numbers whose text could not be loaded.
    function whenLoaded(from, to) {
        if (finished || !ranges.size) return Promise.resolve({ missing: failedPages(from, to) });
        return new Promise(function (resolve) {
            var wanted = [];
            for (var k = rangeOf(Math.max(1, from)); k <= rangeOf(Math.max(1, to - 1)); k++) {
                if (ranges.has(k)) wanted.push(k);
            }
            waiters.push({ from: from, to: to, ranges: wanted, resolve: resolve });
            settleWaiters();
            if (started) pump();
            else start();
        });
    }
    function failedPages(from, to) {
        var out = lost.filter(function (n) { return n >= from && n < to; });
        ranges.forEach(function (range) {
            if (range.state !== 'failed') return;
            range.pages.forEach(function (n) { if (n >= from && n < to) out.push(n); });
        });
        return out.sort(function (a, b) { return a - b; });
    }
    function settled(k) {
        var range = ranges.get(k);
        return !range || range.state === 'done' || range.state === 'failed';
    }
    function settleWaiters() {
        waiters = waiters.filter(function (waiter) {
            if (!waiter.ranges.every(settled)) return true;
            waiter.resolve({ missing: failedPages(waiter.from, waiter.to) });
            return false;
        });
    }

    function idle(k) { var range = ranges.get(k); return !!range && range.state === 'pending'; }
    function visibleRanges(pages) {
        var out = [];
        pages.forEach(function (pf) {
            if (!documentModel.isTextPending(pf)) return;
            var k = rangeOf(documentModel.pageNumber(pf));
            if (out.indexOf(k) < 0) out.push(k);
        });
        return out;
    }
    function nextRange(visible) {
        for (var i = 0; i < visible.length; i++) if (idle(visible[i])) return visible[i];
        for (var w = 0; w < waiters.length; w++) {
            var mine = waiters[w].ranges;
            for (var j = 0; j < mine.length; j++) if (idle(mine[j])) return mine[j];
        }
        var here = rangeOf(navigation.page() || 1);
        var best = null, bestCost = Infinity;
        ranges.forEach(function (range, k) {
            if (range.state !== 'pending') return;
            // Forward is where reading goes; behind costs twice as much.
            var cost = k >= here ? k - here : 2 * (here - k);
            if (cost < bestCost) { bestCost = cost; best = k; }
        });
        return best;
    }

    function pump(visiblePages) {
        if (!started || finished) return;
        var visible = visibleRanges(visiblePages || visibleFrames());
        var k;
        while (inFlight < SLOTS && (k = nextRange(visible)) != null) load(k);
        // One extra slot for what is on screen now.
        if (inFlight > SLOTS) return;
        for (var i = 0; i < visible.length; i++) {
            if (idle(visible[i])) { load(visible[i]); break; }
        }
    }

    function load(k) {
        var range = ranges.get(k);
        var released = false;
        range.state = 'loading';
        inFlight++;
        fetch(src + k + '.json', { cache: 'no-store' }).then(function (response) {
            if (!response.ok) throw new Error('HTTP ' + response.status);
            return response.json();
        }).then(function (data) {
            // Text is absolutely positioned. Read the visible frames once
            // before inserting it and fill the vacated slot immediately.
            var visible = visibleFrames();
            inFlight--;
            released = true;
            pump(visible);
            insert(range, data, visible);
            range.state = 'done';
        }).catch(function (error) {
            range.tries++;
            if (range.tries < RETRIES) {
                range.state = 'retry';
                window.setTimeout(function () { range.state = 'pending'; pump(); }, 300 * range.tries);
            } else {
                range.state = 'failed';
                range.resting = true;
                window.setTimeout(function () { range.resting = false; tryAgain(); pump(); }, AGAIN_MS);
                if (range.tries === RETRIES) window.console.warn('reader: no text for pages ' + range.pages[0] + '–'
                    + range.pages[range.pages.length - 1] + ': ' + error);
            }
        }).then(function () {
            if (!released) { inFlight--; pump(); }
            settleWaiters();
            checkFinished();
        });
    }

    function insert(range, data, visible) {
        var first = data && data.first;
        var markup = data && data.pages;
        if (!(first > 0) || !Array.isArray(markup)) throw new Error('malformed text range');
        if (!range.pages.every(function (n) { return typeof markup[n - first] === 'string'; })) {
            throw new Error('incomplete text range');
        }
        var done = [];
        for (var i = 0; i < markup.length; i++) {
            var n = first + i;
            if (range.pages.indexOf(n) < 0) continue;
            var pf = documentModel.page(n);
            var pc = documentModel.pageContent(pf);
            if (!pf || !pc || !documentModel.isTextPending(pf)) continue;
            if ((data.failed || []).indexOf(n) >= 0) {
                lost.push(n);
                window.console.warn('reader: the text of page ' + n + ' could not be read');
            }
            if (markup[i]) pc.insertAdjacentHTML('beforeend', markup[i]);
            if ((data.ocr || []).indexOf(n) >= 0) pf.setAttribute('data-reader-ocr', 'pending');
            pf.removeAttribute('data-reader-pending');
            done.push(n);
        }
        if (done.length) {
            document.dispatchEvent(new CustomEvent('pdf2html-text-ready', { detail: { pages: done, visible: visible } }));
        }
    }

    function checkFinished() {
        if (finished) return;
        var open = false;
        ranges.forEach(function (range) { if (range.state !== 'done' && range.state !== 'failed') open = true; });
        if (open) return;
        if (!settledAll) {
            settledAll = true;
            root().setAttribute('data-reader-text', 'complete');
            document.dispatchEvent(new CustomEvent('pdf2html-text-complete'));
            settleWaiters();
        }
        for (var range of ranges.values()) if (range.state === 'failed') return;
        finished = true;
        onScreen = null;
        documentModel.container().removeEventListener('scroll', viewChanged);
        document.removeEventListener('pdf2html-page-change', viewChanged);
        document.removeEventListener('pdf2html-viewport-change', viewChanged);
        window.removeEventListener('resize', viewChanged);
    }

    function startAfterRaster() {
        // On long documents several text batches keep the worker pool busy
        // and can deliver many DOM nodes before the first raster paints.
        // A short first-paint head start lets the existing renderer finish
        // without the book's text competing for CPU. Text requests made by
        // a user action still start immediately through whenLoaded().
        function sharpOnScreen(img) {
            if (!img?.complete || img.naturalWidth < 2) return false;
            var box = img.getBoundingClientRect();
            return box.width && box.bottom > 0 && box.top < window.innerHeight
                && img.naturalWidth >= Math.round(box.width * window.devicePixelRatio) - 1;
        }
        if (documentModel.visiblePages().some(function (page) {
            return sharpOnScreen(page.querySelector('img.bi'));
        })) {
            start();
            return;
        }
        var timer = window.setTimeout(finish, 250);
        document.addEventListener('load', imageLoaded, true);
        document.addEventListener('pdf2html-raster-ready', imageLoaded, true);
        function finish() {
            window.clearTimeout(timer);
            document.removeEventListener('load', imageLoaded, true);
            document.removeEventListener('pdf2html-raster-ready', imageLoaded, true);
            start();
        }
        function imageLoaded(event) {
            var img = event.target;
            if (img.matches?.('.pf img.bi') && sharpOnScreen(img)) {
                document.removeEventListener('load', imageLoaded, true);
                document.removeEventListener('pdf2html-raster-ready', imageLoaded, true);
                window.requestAnimationFrame(finish);
            }
        }
    }

    function start() {
        if (started) return;
        started = true;
        pump();
    }

    function mount() {
        var html = root();
        if (!html || html.getAttribute('data-reader-text') !== 'loading') {
            finished = true;
            return;
        }
        src = html.getAttribute('data-reader-text-src');
        size = parseInt(html.getAttribute('data-reader-text-range'), 10);
        if (!src || !(size > 0)) { finished = true; return; }
        documentModel.pages().forEach(function (pf) {
            if (!documentModel.isTextPending(pf)) return;
            var n = documentModel.pageNumber(pf);
            var k = rangeOf(n);
            if (!ranges.has(k)) ranges.set(k, { pages: [], state: 'pending', tries: 0 });
            ranges.get(k).pages.push(n);
        });
        if (!ranges.size) { checkFinished(); return; }
        documentModel.container().addEventListener('scroll', viewChanged, { passive: true });
        document.addEventListener('pdf2html-page-change', viewChanged);
        document.addEventListener('pdf2html-viewport-change', viewChanged);
        window.addEventListener('resize', viewChanged);
        var large = ranges.size > SLOTS && (!core.daemon?.embedded || core.daemon.warm);
        // A stream arrives late in navigation. Give the landing image
        // priority if the server has already supplied its visible text.
        var streamed = core.daemon?.streamed && !documentModel.visiblePages().some(documentModel.isTextPending);
        if (!document.hidden && (large || streamed)) startAfterRaster();
        else start();
    }

    return { mount: mount, whenLoaded: whenLoaded };
}
