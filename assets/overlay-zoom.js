// Page zoom: auto-fit, per-document preference, and where the zoom lives.
//
// The reader shell lays pages out at the PDF's native CSS-pixel size (1 PDF pt ≈ 1 px),
// which varies wildly: A4 ≈ 595px, US Letter 612px, 16:9 slide deck 1920px,
// posters even more. A fixed multiplier is wrong across that range, so the
// default is auto-fit: the first page occupies ~85% of #page-container's
// width. Stored values are either the sentinel 'auto' (default) or a raw
// numeric multiplier set via `:zoom N` / the settings slider.
//
// The zoom is the CSS variable --pdf2html-zoom on #page-container, applied by
// overlay.css as `zoom` on each `.pf`. It must never be `zoom` on the scroller
// itself: a zoomed scroller measures scrollTop/scrollBy/clientHeight in its
// own unzoomed units, which multiplies every Vimium j/d step by the zoom.
//
// Persistence is per-document, through the document state (overlay-state.js,
// localStorage `pdf2html-zoom:<hash>` plus the daemon copy):
//   zoom (per document)   — this doc's setting (preferred)
//   pdf2html-zoom         — global fallback / no-hash docs (localStorage only)
// A daemon copy that arrives after load and differs is applied.
export function createZoom(core) {
    var document = core.document;
    var window = core.window;
    var storage = core.storage;
    var documentState = core.documentState;
    var entryHash = core.entryHash;
    var documentModel = core.documentModel;
    var requestAnimationFrame = core.requestAnimationFrame;

    var GLOBAL_KEY = 'pdf2html-zoom';
    // Auto opens a document as Chrome's own viewer does: fit to width, but
    // never above the PDF's 100 % (96 CSS px per inch = 4/3 px per point).
    // A 1920 pt slide needs less than half size to fit half a screen.
    // daemon/reader.py (landing_width) repeats this arithmetic.
    var MIN_AUTO = 0.25, MAX_AUTO = 4 / 3;
    var MIN_MANUAL = 0.25, MAX_MANUAL = 10;
    var mode = 'auto';
    var zoom = 1.0;
    var pageWidth = 0, displayedMode = 'auto', pinch = null, savingFit = false;

    function readPref() {
        var v = entryHash() ? documentState.get('zoom') : null;
        if (v !== null && v !== undefined) return String(v);
        try { return storage.getItem(GLOBAL_KEY); } catch (e) { return null; }
    }
    function writePref(value) {
        if (entryHash()) { documentState.set('zoom', value); return; }
        try { storage.setItem(GLOBAL_KEY, value); } catch (e) { /* storage full or blocked: this zoom lasts until the page closes */ }
    }

    function autoFit(width) {
        var root = documentModel.container();
        var vw = width || (root ? root.clientWidth : 0);
        if (!pageWidth || !vw) return 1.0;
        return Math.min(MAX_AUTO, Math.max(MIN_AUTO, 0.85 * vw / pageWidth));
    }

    function rescaled(refit) { document.dispatchEvent(new CustomEvent('pdf2html-rescaled', { detail: { refit: refit } })); }

    // Rescaling pages moves every scroll offset, so carry the reading
    // position across the change explicitly.
    function apply(value, save, interactive, gesture) {
        var root = documentModel.container();
        if (!root) return;
        if (!gesture) pinch = null;
        savingFit = mode === 'auto' && !!save;
        zoom = value;
        var property = '--pdf2html-zoom';
        documentModel.changeZoom(function measure() {
            var previous = root.style.getPropertyValue(property);
            var top = root.scrollTop, left = root.scrollLeft;
            // Reusing the PDF point avoids accumulating half-pixel scroll
            // rounding on every frame of a long trackpad gesture.
            var anchor = gesture ? gesture.anchor : documentModel.viewAnchor();
            // The gap before a page is a screen-pixel lead (including
            // jumps made during decode), not a position inside the PDF.
            if (!gesture && anchor && anchor.y < 0) anchor.y *= parseFloat(previous) / value;
            root.style.setProperty(property, String(value));
            documentModel.restoreViewAnchor(anchor, true);
            rescaled(!save);
            // Absolute changes and jumps without coverage can roll back
            // before paint. Relative keys can immediately reuse the paper.
            return function () {
                root.style.setProperty(property, previous);
                documentModel.scrollTo(top, left);
                rescaled(!save);
            };
        }, function complete(ok) {
            savingFit = false;
            if (!ok) {
                pinch = null;
                zoom = parseFloat(root.style.getPropertyValue(property)) || 1;
                mode = displayedMode;
                core.notify('Could not render this zoom. Kept the previous size.', { error: true });
                return;
            }
            displayedMode = mode;
            if (save) writePref(mode === 'auto' ? 'auto' : String(value));
            document.dispatchEvent(new CustomEvent('pdf2html-viewport-change'));
        }, interactive);
    }

    function set(value) {
        if (value === 'auto') {
            mode = 'auto';
            apply(autoFit(), true);
            return;
        }
        var num = typeof value === 'number' ? value : parseFloat(value);
        if (!isFinite(num) || num < MIN_MANUAL || num > MAX_MANUAL) return;
        mode = 'manual';
        apply(num, true);
    }

    // Relative step (Ctrl/Cmd +/-), clamped to the manual range.
    function clamp(value) { return Math.min(MAX_MANUAL, Math.max(MIN_MANUAL, value)); }
    function step(factor) { return clamp(Math.round(zoom * factor * 1000) / 1000); }
    function scaleBy(factor) {
        if (!isFinite(factor) || factor <= 0) return;
        mode = 'manual';
        apply(step(factor), true, true);
    }

    // Chrome reports trackpad magnification as pixel-mode Ctrl+wheel.
    // Keep the sidebar out of the gesture entirely. Every frame takes the
    // same immediate reader zoom path as +/- without waiting for a decode
    // or rounding a small movement to a keyboard step.
    function onPinch(event) {
        if (!event.ctrlKey || event.altKey || event.metaKey || !event.cancelable ||
            event.defaultPrevented || event.deltaMode !== 0 || !event.deltaY ||
            (window.visualViewport && window.visualViewport.scale !== 1)) return;
        event.preventDefault();
        var now = event.timeStamp;
        var root = documentModel.container();
        if (!pinch || (!pinch.queued && now - pinch.time > 200)) pinch = { target: zoom };
        var g = pinch;
        g.time = now;
        if (!g.anchor || event.clientX !== g.x || event.clientY !== g.y ||
                g.left !== root.scrollLeft || g.top !== root.scrollTop) {
            g.x = event.clientX;
            g.y = event.clientY;
            g.anchor = documentModel.viewAnchor(null, g);
            g.left = root.scrollLeft;
            g.top = root.scrollTop;
        }
        // Chromium converts a pinch to 100 * log(scale) in device
        // pixels, then exposes the inverse wheel delta in CSS pixels.
        // Read the ratio on each event so the same movement works when
        // the tab moves between displays. Only large whole-pixel notches
        // use the discrete Ctrl+mouse wheel step.
        var dy = event.deltaY * (window.devicePixelRatio || 1);
        g.notch = Math.abs(dy) > 80 && Math.abs(dy - Math.round(dy)) < 0.001;
        var factor = g.notch ? (dy < 0 ? 1 / 0.9 : 0.9) : Math.exp(-dy / 100);
        g.target = clamp(g.target * factor);
        if (g.queued) return;
        g.queued = true;
        requestAnimationFrame(function move() {
            if (pinch !== g) return;
            if (g.target === zoom) { g.queued = false; return; }
            // A busy browser may deliver several movements in a single
            // wheel event. Split only those jumps over successive paints.
            // Ordinary deltas reach their exact target on the first frame.
            var next = g.notch ? g.target : Math.min(zoom * 1.045, Math.max(zoom / 1.045, g.target));
            mode = 'manual';
            apply(next, true, 'pinch', g);
            g.left = root.scrollLeft;
            g.top = root.scrollTop;
            g.queued = g.target !== zoom;
            if (g.queued && pinch === g) requestAnimationFrame(move);
        });
    }

    // Apply a stored preference without writing it back.
    function applyPref(raw, mounting) {
        var initial = raw === null || raw === 'auto' ? NaN : parseFloat(raw);
        if (isFinite(initial) && initial >= MIN_MANUAL && initial <= MAX_MANUAL) mode = 'manual';
        else { mode = 'auto'; initial = autoFit(mounting ? window.innerWidth : 0); }
        if (mounting) {
            // Set the scale before the first layout of the page frames.
            // At mount there is no reading anchor yet. Verify the usable
            // width for windows with a non-overlay scrollbar.
            var root = documentModel.container();
            if (!root) return;
            zoom = initial;
            root.style.setProperty('--pdf2html-zoom', String(zoom));
            if (mode === 'auto' && root.clientWidth !== window.innerWidth) {
                zoom = autoFit();
                root.style.setProperty('--pdf2html-zoom', String(zoom));
            }
            return;
        }
        apply(initial);
    }

    function current() { return zoom; }
    function isAuto() { return mode === 'auto'; }

    function mount() {
        // Read the native page width before the first zoom is applied.
        var first = documentModel.page(1);
        pageWidth = first ? parseFloat(first.style.width) || first.getBoundingClientRect().width : 0;

        applyPref(readPref(), true);
        displayedMode = mode;
        document.addEventListener('wheel', onPinch, { capture: true, passive: false });
        // Another origin or browser saved a different zoom for this document.
        documentState.onChange('zoom', function () { applyPref(readPref()); });

        // Re-fit on viewport resize in auto mode, rAF-throttled so a drag
        // resize doesn't trigger a storm of zoom writes.
        var pending = false;
        window.addEventListener('resize', function () {
            if (mode !== 'auto' || pending) return;
            pending = true;
            requestAnimationFrame(function () {
                pending = false;
                // A resize can supersede an in-flight Cmd+0 while its
                // pixels decode. The replacement inherits the user's
                // pending reset, but an ordinary resize never writes a pref.
                if (mode === 'auto') apply(autoFit(), savingFit);
            });
        });
    }

    // Steps come in rows. Start on the next one the moment this one shows.
    function prepareNext(factor) {
        if (step(factor) !== zoom) documentModel.prepareZoom(step(factor));
    }
    function prepareStep(factor, landing) {
        if (!landing) documentModel.prepareZoom([step(factor), step(1 / factor)]);
        else if (isAuto()) documentModel.prepareZoom(step(factor), true);
    }
    return { mount: mount, set: set, scaleBy: scaleBy, prepareStep: prepareStep, prepareNext: prepareNext,
        finishStep: documentModel.finishZoom, current: current, isAuto: isAuto };
}

// ⌘/Ctrl with + − 0 zooms the pages, never the browser: browser zoom
// scales the sidebar and controls and leaves fit-width pages as they
// were. Taken in the capture phase, before the browser's own zoom.
export function registerZoomKeys(document, zoom) {
    var STEP = 0.9;
    var timer = null, stepped = 0;
    function scheduleStep() {
        if (timer) clearTimeout(timer);
        if (document.documentElement.dataset.readerText === 'complete') {
            timer = setTimeout(function () { zoom.prepareStep(1 / STEP); }, 120);
        }
    }
    document.addEventListener('pdf2html-page-change', scheduleStep);
    document.addEventListener('pdf2html-text-complete', scheduleStep);
    document.addEventListener('pdf2html-viewport-change', function () {
        if (stepped) zoom.prepareNext(stepped);
        stepped = 0;
        scheduleStep();
    });
    document.addEventListener('visibilitychange', scheduleStep);
    // Committed jumps often precede a closer look. The page queue
    // can prepare a zoom in a spare slot once the landing has started.
    document.addEventListener('pdf2html-jumped', function () {
        if (document.documentElement.dataset.readerText === 'complete') zoom.prepareStep(1 / STEP, true);
    });
    scheduleStep();
    // Resolve each event against the active layout. On Norwegian
    // keyboards the physical US Minus produces + and Slash produces -.
    // Do not let a conflicting position override a printable symbol.
    function action(e) {
        switch (e.key) {
            case '+': case '=': case '＋': return 1;
            case '-': case '_': case '−': case '－': return -1;
            case '0': return 0;
        }
        if (e.key && e.key !== 'Unidentified') return null;
        switch (e.code) {
            case 'Equal': case 'NumpadAdd': return 1;
            case 'Minus': case 'NumpadSubtract': return -1;
            case 'Digit0': case 'Numpad0': return 0;
        }
        return null;
    }
    document.addEventListener('keydown', function (e) {
        if (!(e.metaKey || e.ctrlKey) || e.altKey || e.isComposing) return;
        var direction = action(e);
        if (direction === null) return;
        e.preventDefault(); e.stopPropagation();
        stepped = direction > 0 ? 1 / STEP : direction && STEP;
        if (direction === 0) zoom.set('auto');
        else zoom.scaleBy(stepped);
    }, true);
    document.addEventListener('keyup', function (e) {
        if (action(e) !== null) zoom.finishStep();
    }, true);
}
