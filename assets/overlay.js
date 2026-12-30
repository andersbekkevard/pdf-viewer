import { mountTiming } from './overlay-timing.js';
// ============================================================================
// pdf_viewer overlay — runtime layer on top of the reader shell
// (daemon/reader.py).
//
// Served as /_assets/overlay.js, loaded via <script type="module"> in each
// reader shell. Module scripts defer by default, so everything
// runs after HTML parse, before DOMContentLoaded handlers registered later.
//
// This is the composition root: it builds the concept modules in
// assets/overlay-*.js, hands each one its capabilities explicitly, mounts
// them in order, and owns the few key bindings that span modules (Escape
// priority, the Tab guard, count-prefixed page and chapter motions).
// ============================================================================

import { daemon } from './overlay-daemon.js';
import { el, isInputTarget } from './overlay-dom.js';
import { createLiveReload } from './overlay-livereload.js';
import { createPreferences } from './overlay-prefs.js';
import { createDocumentState } from './overlay-state.js';
import { createDocumentModel } from './overlay-document.js';
import { createZoom, registerZoomKeys } from './overlay-zoom.js';
import { createNavigation } from './overlay-navigation.js';
import { createScrollOff } from './overlay-scrolloff.js';
import { createTextInteraction } from './overlay-text.js';
import { createTextFit } from './overlay-textfit.js';
import { createOcr } from './overlay-ocr.js';
import { createLinks } from './overlay-links.js';
import { createDragEnd } from './overlay-drag.js';
import { createReaderText } from './overlay-readertext.js';
import { createSearch } from './overlay-search.js';
import { createFinger } from './overlay-finger.js';
import { createLibrary } from './overlay-library.js';
import { createSettings } from './overlay-settings.js';
import { createFocusRouting } from './overlay-focus.js';
import { createPins } from './overlay-pins.js';
import { createSidebar } from './overlay-sidebar.js';
import { createPageCounter } from './overlay-pageno.js';
import { createCommandSurface } from './overlay-commands.js';
import { createToast } from './overlay-toast.js';

export let mountOverlay;

(function () {
    'use strict';

    // A module tag on the daemon's own page mounts the parsed document. The
    // old content script connected its transport before importing this module.
    // The current script loads the module in parallel and mounts it explicitly.
    var extensionModule = import.meta.url.startsWith('chrome-extension:');
    if (daemon.embedded || (!extensionModule && document.getElementById('pdf2html-overlay-js'))) {
        if (document.readyState === 'loading' && !daemon.embedded) document.addEventListener('DOMContentLoaded', init);
        else init();
    }

    mountOverlay = init;

    // The cache-entry hash: the shell's <meta> tag, else the /r/<hash>/ path.
    function entryHash() {
        var meta = document.querySelector('meta[name="pdf2html-hash"]');
        if (meta && meta.content) return meta.content;
        var m = location.pathname.match(/^\/r\/([a-f0-9]{6,32})\//);
        return m ? m[1] : null;
    }

    function init() {
        mountTiming(entryHash());
        var base = { document: document, window: window, requestAnimationFrame: requestAnimationFrame, daemon: daemon };
        function withBase(extra) { return Object.assign({}, base, extra); }

        var prefs = createPreferences(daemon.storage, window);
        var documentState = createDocumentState({ fetch: daemon.fetch, storage: daemon.storage,
            entryHash: entryHash, window: window, initial: daemon.readerState,
            notify: function (message, options) { toast.show(message, options); } });
        var documentModel = createDocumentModel(base);
        var zoom = createZoom(withBase({ storage: daemon.storage, documentState: documentState, entryHash: entryHash,
            notify: function (message, options) { toast.show(message, options); },
            documentModel: documentModel }));
        // daemon.location/history: at a PDF's own address the fragment is the
        // extension's (`#page=<n>`), and the page asked for comes from there.
        var navigation = createNavigation(withBase({
            location: daemon.location, history: daemon.history, documentState: documentState, entryHash: entryHash,
            documentModel: documentModel, ownPlace: documentState.validPosition(daemon.ownPlace),
        }));
        var scrollOff = createScrollOff(withBase({ performance: performance, prefs: prefs, documentModel: documentModel }));
        var toast = createToast(base);
        // The library is built below; the quote reference reads it late.
        var library = null;
        var readerText = createReaderText(withBase({ fetch: daemon.fetch, documentModel: documentModel,
            navigation: navigation }));
        var text = createTextInteraction(withBase({
            navigator: navigator, navigation: navigation, documentModel: documentModel, scrollOff: scrollOff,
            location: location, notify: toast.show,
            sourceRef: function () { return library ? library.currentSourceRef() : ''; },
            readerText: readerText,
        }));
        // Finger and search each yield to the other; the late binding keeps
        // construction order simple.
        var finger = null;
        var search = createSearch(withBase({
            Range: Range, NodeFilter: NodeFilter, Highlight: window.Highlight, CSS: window.CSS,
            el: el, isInputTarget: isInputTarget, prefs: prefs, documentModel: documentModel, scrollOff: scrollOff,
            isFingerActive: function () { return !!finger && finger.isActive(); },
        }));
        finger = createFinger({
            closeSearch: search.close,
            visiblePages: documentModel.visiblePages,
            writeClip: function (value) {
                return text.writeClip(value).then(function (ok) {
                    toast.show(ok ? 'Copied ' + value : 'Could not copy to the clipboard', { error: !ok });
                    return ok;
                });
            },
        });
        library = createLibrary({ document: document, location: location, history: history, daemon: daemon,
            fetch: daemon.fetch, entryHash: entryHash, notify: toast.show });
        var settings = createSettings({ document: document, prefs: prefs, zoom: zoom });
        var focus = createFocusRouting(base);
        var pins = createPins(withBase({ documentState: documentState, documentModel: documentModel,
            navigation: navigation, notify: toast.show }));
        var commands = null;
        var sidebar = createSidebar(withBase({
            fetch: daemon.fetch, prefs: prefs, focus: focus, navigation: navigation, pins: pins, documentState: documentState,
            documentModel: documentModel, entryHash: entryHash, openSettings: settings.toggle,
            toggleCheatsheet: function () { commands.toggleCheatsheet(); },
        }));
        var pageCounter = createPageCounter(withBase({ prefs: prefs, navigation: navigation,
            documentModel: documentModel, isInputTarget: isInputTarget }));
        commands = createCommandSurface({ document: document, window: window, location: location, daemon: daemon,
            prefs: prefs, zoom: zoom, navigation: navigation, text: text, library: library,
            pins: pins, showPins: function () { sidebar.showPins(); },
            finger: finger, settings: settings, isInputTarget: isInputTarget, notify: toast.show,
            documentModel: documentModel, search: search, readerText: readerText, entryHash: entryHash,
            jumpBack: function () { jump(navigation.back, 'Back', 'Nothing to go back to'); },
            jumpForward: function () { jump(navigation.forward, 'Forward', 'Nothing to go forward to'); } });
        function jump(travel, word, empty) {
            var position = travel();
            toast.show(position ? word + ' to p. ' + position.page : empty, { error: !position });
        }
        registerJumpHistoryKeys(jump, navigation);
        applyDarkPages(prefs, toast.show);

        // Order matters where one mount measures what another builds: zoom
        // before anything measures pages, and the sidebar before focus
        // routing hooks into it.
        // Set both inherited preferences before measuring the first page.
        // A late scroll-padding change otherwise restyles every text layer.
        scrollOff.mount();
        zoom.mount();
        navigation.init();
        rememberViewport(documentModel);
        var textFit = createTextFit(withBase({ documentModel: documentModel }));
        textFit.mount();
        createLinks(withBase({ documentModel: documentModel, navigation: navigation })).mount();
        createDragEnd(withBase({ documentModel: documentModel })).mount();
        var resolvePageSizes = documentModel.mountRasterLifecycle();
        readerText.mount();
        createOcr(withBase({ fetch: daemon.fetch, documentModel: documentModel, textFit: textFit,
            entryHash: entryHash })).mount();
        search.mount();
        pins.mount();
        sidebar.mount();
        pageCounter.mount();
        createLiveReload({ window: window, daemon: daemon, prefs: prefs, fetch: daemon.fetch,
            documentState: documentState, entryHash: entryHash, place: navigation.place });
        focus.mount();
        commands.init();
        registerEscapeHandler(commands, finger, settings, sidebar, prefs);
        registerDocumentTabGuard();
        registerZoomKeys(document, zoom);
        registerCountedMotions(navigation, text);
        registerArrowKeys(navigation, text, documentModel, sidebar, focus, finger);
        // In place, :path and quotes already know the source. Keep a
        // potentially large library response out of the first frame.
        // Opening the finder still requests it immediately.
        if (daemon.embedded && daemon.sourceRef) {
            var timer = setTimeout(loadLibrary, 300);
            document.addEventListener('pdf2html-raster-ready', loadLibrary);
            function loadLibrary() {
                clearTimeout(timer);
                document.removeEventListener('pdf2html-raster-ready', loadLibrary);
                requestAnimationFrame(library.load);
            }
        } else library.load();
        return { resolvePageSizes: resolvePageSizes };
    }

    // ------------------------------------------------------------------------
    // Escape: priority chain — finder/palette → finger → settings → help →
    // sidebar → clear selection. Capture phase, since Vimium also listens for
    // Escape. `/` search handles its own Escape on window capture first.
    // ------------------------------------------------------------------------
    function registerEscapeHandler(commands, finger, settings, sidebar, prefs) {
        document.addEventListener('keydown', function (e) {
            if (e.key !== 'Escape') return;
            if (commands.closeFinderOrPalette()) { e.preventDefault(); e.stopPropagation(); return; }
            if (finger.isActive()) { e.preventDefault(); e.stopPropagation(); finger.closeFingerMode(); return; }
            // Before the test for a text field: the sliders in Settings are inputs.
            if (settings.close()) return;
            if (isInputTarget(e.target)) return;
            if (commands.closeHelp()) return;
            if (sidebar.isShown()) { sidebar.close(); return; }
            if (!prefs.get('escClearsSelection')) return;
            var sel = window.getSelection();
            if (sel && !sel.isCollapsed) sel.removeAllRanges();
        }, true);
    }

    // Bare Tab in page content walks the browser's focus order through
    // page links/anchors and can scroll to a different page. Keep Tab local to
    // overlay chrome and inputs; on the PDF surface, it is intentionally inert.
    function registerDocumentTabGuard() {
        document.addEventListener('keydown', function (e) {
            if (e.key !== 'Tab') return;
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            if (isInputTarget(e.target)) return;
            var t = e.target instanceof Element ? e.target : document.activeElement;
            if (t && t.closest && t.closest(
                '#pdf2html-palette, #pdf2html-finder, #pdf2html-settings, '
                + '#pdf2html-cheatsheet, #sidebar, #pdf2html-toggle'
            )) return;
            if (t === document.body
                || t === document.documentElement
                || (t && t.closest && t.closest('#page-container'))) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);
    }

    // The page width the next open of a document should render for.
    function rememberViewport(documentModel) {
        var root = documentModel.container();
        if (!root || !root.clientWidth) return;
        daemon.viewport(root.clientWidth, window.devicePixelRatio || 1);
    }

    // ⌘Z undoes the last jump and ⌘⇧Z redoes it: an outline click, a link, a
    // page number, gg/G, a find match. Text fields keep their own undo.
    function registerJumpHistoryKeys(jump, navigation) {
        document.addEventListener('keydown', function (e) {
            if (!e.metaKey || e.ctrlKey || e.altKey) return;
            if (e.key !== 'z' && e.key !== 'Z') return;
            if (isInputTarget(e.target)) return;
            e.preventDefault(); e.stopPropagation();
            if (e.shiftKey) jump(navigation.forward, 'Forward', 'Nothing to go forward to');
            else jump(navigation.back, 'Back', 'Nothing to go back to');
        }, true);
    }

    // Dark pages: a class on <body>; overlay.css inverts the page frames.
    // Option+N toggles it, as Anders Dark Mode does for other sites. While that
    // extension is installed, Chrome hands Option+N to it and never to the page,
    // so the extension sends `pdf2html-toggle-dark` here instead; the key
    // handler covers a browser without it. The choice is remembered and every
    // open viewer tab follows it.
    function applyDarkPages(prefs, notify) {
        function apply() { document.body.classList.toggle('pdf2html-dark-pages', prefs.get('darkPages')); }
        function toggle() {
            notify(prefs.toggle('darkPages') ? 'Dark pages on' : 'Dark pages off');
        }
        prefs.onChange('darkPages', apply);
        document.addEventListener('pdf2html-toggle-dark', toggle);
        document.addEventListener('keydown', function (e) {
            if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || e.code !== 'KeyN') return;
            if (isInputTarget(e.target)) return;
            e.preventDefault(); e.stopPropagation();
            toggle();
        }, true);
        apply();
    }

    // ------------------------------------------------------------------------
    // The keys any PDF viewer answers to: ←/→ turn pages (the same motion as
    // q/e, so an active selection extends pagewise), ↑/↓ scroll, Space and
    // Shift-Space or PageDown/PageUp move a screen, Home/End go to the ends.
    // The scroller rarely has focus, so the browser's own key scrolling
    // cannot be relied on. Left alone: arrows with a modifier (Shift extends
    // a selection, ⌘ jumps to the ends), text fields, any open overlay, and
    // the sidebar, which uses ←/→ for its tabs and ↑/↓ for its selector.
    // ------------------------------------------------------------------------
    var ARROW_SCROLL_STEP = 60;
    function registerArrowKeys(navigation, text, documentModel, sidebar, focus, finger) {
        document.addEventListener('keydown', function (e) {
            var k = e.key;
            var paging = k === ' ' || k === 'PageDown' || k === 'PageUp' || k === 'Home' || k === 'End';
            if (!paging && k !== 'ArrowLeft' && k !== 'ArrowRight' && k !== 'ArrowUp' && k !== 'ArrowDown') return;
            if (e.metaKey || e.ctrlKey || e.altKey || (e.shiftKey && k !== ' ')) return;
            // A focused button or link takes Space itself.
            if (k === ' ' && e.target && e.target.closest && e.target.closest('button, a[href], [role="button"]')) return;
            if (isInputTarget(e.target) || finger.isActive()) return;
            if (document.querySelector('#pdf2html-palette, #pdf2html-finder, #pdf2html-settings, '
                + '#pdf2html-cheatsheet, #pdf2html-search')) return;
            var horizontal = k === 'ArrowLeft' || k === 'ArrowRight';
            if (horizontal ? sidebar.isShown() : (sidebar.isShown() && focus.isSidebarScope())) return;
            var root = documentModel.container();
            if (!root) return;
            e.preventDefault(); e.stopPropagation();
            if (paging) {
                var screen = Math.max(ARROW_SCROLL_STEP, root.clientHeight * 0.9);
                if (k === 'Home' || k === 'End') {
                    navigation.remember();
                    documentModel.scrollTo(k === 'Home' ? 0 : root.scrollHeight);
                }
                else documentModel.scrollOn((k === 'PageUp' || (k === ' ' && e.shiftKey)) ? -screen : screen);
            } else if (horizontal) {
                var delta = k === 'ArrowRight' ? 1 : -1;
                if (!text.extendSelectionByPage(delta)) navigation.stepPage(delta);
            } else {
                documentModel.scrollBy(k === 'ArrowDown' ? ARROW_SCROLL_STEP : -ARROW_SCROLL_STEP, false);
            }
        }, true);
    }

    // ------------------------------------------------------------------------
    // Count-prefixed motions — the overlay's only count-prefix binding.
    //   e / q / E : +1 / -1 / -1 page (10e = +10 pages, 10q = -10 pages)
    //   c / C     : ±1 chapter (3c = +3 chapters, 3C = -3 chapters)
    // Bare keys = ±1. Digits buffer until a motion fires, 1.5 s elapses, or
    // any other key cancels. On localhost:7435 this needs the Vimium
    // exclusion rule for `e q E c C 0-9`; at a PDF's own address the extension
    // hands these keys to the page before Vimium sees them. With an
    // active browser selection, e/q/E extend its focus end pagewise instead
    // of moving the viewport, and bare `c` selects the whole chapter.
    // ------------------------------------------------------------------------
    function registerCountedMotions(navigation, text) {
        var buf = '';
        var timer = null;
        function clearBuf() {
            buf = '';
            if (timer) { clearTimeout(timer); timer = null; }
        }
        document.addEventListener('keydown', function (e) {
            // Shift comes down before the `C` of `3C`.
            if (e.key === 'Shift') return;
            if (isInputTarget(e.target)) { clearBuf(); return; }
            if (e.metaKey || e.ctrlKey || e.altKey) { clearBuf(); return; }
            if (document.querySelector('#pdf2html-settings, #pdf2html-cheatsheet')) { clearBuf(); return; }
            if (e.key >= '0' && e.key <= '9') {
                buf = (buf + e.key).slice(-6);
                e.preventDefault(); e.stopPropagation();
                if (timer) clearTimeout(timer);
                timer = setTimeout(clearBuf, 1500);
                return;
            }
            var k = e.key;
            if (k !== 'e' && k !== 'q' && k !== 'E' && k !== 'c' && k !== 'C') {
                clearBuf();
                return;
            }
            var count = parseInt(buf, 10) || 1;
            clearBuf();
            e.preventDefault(); e.stopPropagation();
            if (k === 'e' || k === 'q' || k === 'E') {
                var delta = k === 'e' ? count : -count;
                if (!text.extendSelectionByPage(delta)) navigation.stepPage(delta);
            } else {
                if (k === 'c' && text.selectCurrentChapterFromSelection()) return;
                navigation.gotoChapterBy(k === 'c' ? count : -count);
            }
        }, true);
    }
})();
