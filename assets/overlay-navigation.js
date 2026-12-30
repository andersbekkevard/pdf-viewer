// Reading position: current-page tracking, chapters, jumps, marks and resume.
//
// Events (on document):
//   pdf2html-page-change     {page}   the page covering most of the viewport
//   pdf2html-chapter-change  {entry}  the outline entry the reader is in, or null
// Listen for `pdf2html-viewport-change` to re-measure after zoom or restore.
// `pdf2html-rescaled` is sent at once when pages change size and the scroll
// offset with them: same place in the document, other pixels. `refit` says the
// reader did not ask for it (a resized window).
//
// Two jump kinds, so every entry point lands the same way:
//   - page jumps put the page top PAGE_LEAD px below the viewport top;
//   - chapter jumps go to the outline entry's point on its page (its
//     heading at the viewport top), falling back to a page jump.
export function createNavigation(core) {
    var document = core.document;
    var window = core.window;
    var location = core.location;
    var history = core.history;
    var documentState = core.documentState;
    var entryHash = core.entryHash;
    var documentModel = core.documentModel;
    var requestAnimationFrame = core.requestAnimationFrame;

    // A sliver of the inter-page gap stays visible: a clear "top of a page"
    // cue without showing the previous page's content.
    var PAGE_LEAD = 8;
    // `C` mid-chapter goes back to the chapter start first, unless the reader
    // is within this many pages of it.
    var CHAPTER_NEAR_THRESHOLD = 2;

    var currentPage = 1;
    var currentChapter = null;
    // The entry the reader last jumped to. Several entries can share a page;
    // the explicit pick wins over the "deepest entry on this page" rule until
    // the reader leaves that page. When its heading is low on the page, the
    // landing shows mostly the next one (`pickedOn`): the pick then lasts while
    // its own page is still on screen.
    var pickedEntry = null, pickedOn = null;
    function pickHolds(page) {
        return !!pickedEntry && (page === pickedEntry.page || (page === pickedOn
            && documentModel.visiblePages().indexOf(documentModel.page(pickedEntry.page)) >= 0));
    }
    // The page that says which chapter the reader is in, with `page` on screen.
    function chapterPage(page) { return pickHolds(page) ? pickedEntry.page : page; }

    // ---------------------------------------------------------------- chapters
    function entries() { return documentModel.outline(); }

    // The entry on the last page at or before `page`, the deepest one there,
    // or null. An outline can end with an entry for an early page (a list of
    // figures), so its own order does not decide.
    function chapterAt(page) {
        if (pickedEntry && pickedEntry.page === page) return pickedEntry;
        var list = entries(), found = null;
        for (var i = 0; i < list.length; i++) if (list[i].page <= page && !(found && found.page > list[i].page)) found = list[i];
        return found;
    }
    // One entry per page, in page order: the chapter boundaries for c/C,
    // page ranges and yank.
    function chapterStarts() {
        var seen = {};
        return entries().slice().sort(function (a, b) { return a.page - b.page; })
            .filter(function (e) { if (seen[e.page]) return false; seen[e.page] = true; return true; });
    }
    // [start, end) pages of the chapter containing `page`; end is the next
    // entry on a later page, or the document end.
    function chapterRange(page) {
        if (!page || page < 1) return null;
        var starts = chapterStarts();
        if (!starts.length) return null;
        var idx = 0;
        for (var i = 0; i < starts.length; i++) { if (starts[i].page <= page) idx = i; else break; }
        var start = starts[idx].page;
        var next = starts[idx + 1];
        return {
            start: start,
            end: next ? next.page : documentModel.totalPages() + 1,
            label: (chapterAt(page) || starts[idx]).label,
        };
    }
    function chapterLabel(page) {
        var entry = chapterAt(chapterPage(page));
        return entry ? entry.label : '';
    }

    // ------------------------------------------------------------------ history
    // Where the reader was before each jump, so a jump can be undone (⌘Z)
    // and redone (⌘⇧Z). A position is a page and how far into it, which
    // survives a zoom change. Jumps made through this module are recorded
    // by `remember`; jumps made elsewhere (Vimium gg/G, the browser's find,
    // Home/End) are recognised in the tracker as a scroll of several screens
    // in one event.
    var HISTORY_MAX = 50;
    var backStack = [];
    var forwardStack = [];
    var quietUntil = 0;

    function here() {
        var anchor = documentModel.viewAnchor();
        var page = anchor && documentModel.pageNumber(anchor.page);
        return page ? { page: page, y: anchor.y, x: anchor.x, asked: askedPage() } : null;
    }
    function samePlace(a, b) {
        return !!a && !!b && a.page === b.page && Math.abs(a.y - b.y) < 0.05;
    }
    // The scroll that follows is ours (or not a navigation): do not let the
    // tracker record it a second time.
    function quiet() { quietUntil = Date.now() + 250; }
    // Before every jump, also those that pins, links and quick open make.
    function remember(position) {
        position = position || here();        // with the page that was asked for
        asked = null;
        record(position);
    }
    function record(position) {
        quiet();
        if (!position) return;
        forwardStack.length = 0;
        if (samePlace(backStack[backStack.length - 1], position)) return;
        backStack.push(position);
        if (backStack.length > HISTORY_MAX) backStack.shift();
    }
    function travel(from, to) {
        var position = from.pop();
        if (!position) return null;
        var target = documentModel.page(position.page);
        if (!target) return null;
        var current = here();
        if (current) to.push(current);
        quiet();
        asked = null;
        documentModel.restoreViewAnchor({ page: target, y: position.y, x: position.x });
        if (position.asked) asked = { page: position.asked, top: documentModel.container().scrollTop, away: 0 };
        return position;
    }
    // Each returns the position it went to ({page, y, x}), or null.
    function back() { return travel(backStack, forwardStack); }
    function forward() { return travel(forwardStack, backStack); }

    // -------------------------------------------------------------------- jumps
    // landPage is the bare scroll; the public jumps record where they left.
    function landPage(n, smooth) {
        var target = documentModel.page(n);
        if (!target) return false;
        documentModel.scrollToPage(target, PAGE_LEAD, smooth);
        var root = documentModel.container();
        var top = Math.max(0, Math.min(root.scrollHeight - root.clientHeight,
            documentModel.pageExtent(target).top - PAGE_LEAD));
        asked = { page: n, top: top, away: Math.abs(root.scrollTop - top) };
        track();
        return true;
    }
    // With several pages on screen the document can end before the last ones
    // reach the top. The page the reader went to is then the current one, until
    // the page moves or the reader goes to another place.
    var asked = null;         // {page, top, away}: where the scroll to it ends, and how far that still is
    function followAsked() {
        if (!asked || previewOrigin) return;     // quick open comes back from its preview
        var away = Math.abs(documentModel.container().scrollTop - asked.top);
        if (away >= asked.away + 1) asked = null; else asked.away = Math.min(asked.away, away);
    }
    function askedPage() {
        var root = documentModel.container();
        if (!asked || Math.abs(root.scrollTop - asked.top) >= 1 || window.visualViewport?.scale > 1) return null;
        var extent = documentModel.pageExtent(documentModel.page(asked.page));
        return extent.top >= root.scrollTop - 1 && extent.bottom <= root.scrollTop + root.clientHeight + 1 ? asked.page : null;
    }
    function gotoPage(n, smooth) {
        if (!documentModel.page(n)) return false;
        remember();
        return landPage(n, smooth);
    }
    // The tracker runs once per frame. Several keys can arrive in that frame:
    // a page or chapter turn or a mark goes by the page the one before it has shown.
    function pageOnScreen() { return askedPage() || documentModel.mostVisiblePage(documentModel.visiblePages()) || currentPage; }
    function stepPage(delta) {
        var total = documentModel.totalPages();
        if (!total) return;
        var page = Math.min(total, Math.max(1, pageOnScreen() + delta));
        // A single page turn is reading, not a jump to come back from.
        if (Math.abs(delta) > 1) remember();
        landPage(page, false);
    }
    // A reader outline entry names a point on its page; land the heading at
    // the viewport top, as a PDF XYZ destination does.
    function gotoPoint(entry) {
        var target = entry.point && documentModel.page(entry.page);
        return !!target && documentModel.scrollToPagePoint(target, entry.point.y, 0);
    }
    // A reader link destination: `point` is {x, y} in the target page's px,
    // or null for the page top. Lands exactly as an outline jump does.
    function gotoDestination(page, point) {
        remember();
        return gotoPoint({ page: page, point: point }) || landPage(page, false);
    }
    function gotoEntry(entry) {
        if (!entry) return;
        remember();
        pickedEntry = entry;
        if (!gotoPoint(entry)) landPage(entry.page, false);
        pickedOn = pageOnScreen();
        updateChapter(chapterAt(chapterPage(pickedOn)));
    }
    function gotoChapter(needle) {
        if (!needle) return;
        var n = String(needle).toLowerCase().trim(), exact = null, sub = null;
        var list = entries();
        for (var i = 0; i < list.length; i++) {
            var label = list[i].label.toLowerCase();
            if (label === n) { exact = list[i]; break; }
            if (!sub && label.indexOf(n) !== -1) sub = list[i];
        }
        gotoEntry(exact || sub);
    }
    function gotoChapterBy(delta) {
        var starts = chapterStarts();
        if (!starts.length || !delta) return;
        var idx = -1, page = chapterPage(pageOnScreen());
        for (var i = 0; i < starts.length; i++) { if (starts[i].page <= page) idx = i; else break; }
        var target;
        if (delta > 0) target = idx + delta;
        else if (delta === -1) {
            if (idx === -1) return;
            target = page - starts[idx].page >= CHAPTER_NEAR_THRESHOLD ? idx : idx - 1;
        } else {
            if (idx === -1) return;
            target = idx + delta;
        }
        gotoEntry(starts[Math.min(starts.length - 1, Math.max(0, target))]);
    }

    // -------------------------------------------------------------------- marks
    // Stored through the document state (overlay-state.js) with per-letter
    // ts; a cleared mark stays as a {deleted, ts} tombstone so another
    // browser's stale copy cannot bring it back. marks() hides tombstones.
    function storedMarks() {
        var all = documentState.get('marks');
        return all && typeof all === 'object' ? Object.assign({}, all) : {};
    }
    function marks() {
        var all = storedMarks(), live = {};
        for (var l in all) if (all[l] && !all[l].deleted && all[l].page) live[l] = all[l];
        return live;
    }
    function saveMarks(value) { if (entryHash()) documentState.set('marks', value); }
    function markLetter(value) {
        if (!value) return null;
        var match = String(value).trim().match(/^[a-zA-Z]$/);
        return match ? match[0].toLowerCase() : null;
    }
    // Each returns {letter, page} for what it acted on, or null.
    function setMark(value) {
        var letter = markLetter(value); if (!letter) return null;
        var page = pageOnScreen();
        var all = storedMarks(); all[letter] = { page: page, label: chapterLabel(page), ts: Date.now() }; saveMarks(all);
        return { letter: letter, page: page };
    }
    function gotoMark(value) {
        var letter = markLetter(value), mark = letter && marks()[letter];
        if (!mark || !mark.page || !gotoPage(mark.page, true)) return null;
        return { letter: letter, page: mark.page };
    }
    function clearMark(value) {
        var letter = markLetter(value); if (!letter) return null;
        var mark = marks()[letter];
        if (!mark) return null;
        var all = storedMarks(); all[letter] = { deleted: true, ts: Date.now() }; saveMarks(all);
        return { letter: letter, page: mark.page };
    }

    // ----------------------------------------------------------------- tracking
    // The one current-page tracker. An IntersectionObserver keeps the overlap
    // scan to the few pages near the viewport; it falls back to every page if
    // that set is stale.
    var track = function () {};      // look again on the next frame
    function updateChapter(entry) {
        if (entry === currentChapter) return;
        currentChapter = entry;
        document.dispatchEvent(new CustomEvent('pdf2html-chapter-change', { detail: { entry: entry } }));
    }
    function mountTracking() {
        var container = documentModel.container();
        var pages = documentModel.pages();
        if (!container || !pages.length) return;
        var lastPage = -1;
        var raf = null;
        document.addEventListener('pdf2html-outline-ready', function () { updateChapter(chapterAt(currentPage)); }, { once: true });

        function update() {
            raf = null;
            // Reuse the binary search for pages on screen. This sees a
            // jump immediately, before any queued intersection callbacks.
            var n = askedPage() || documentModel.mostVisiblePage();
            if (!n) return;
            var left = pickedEntry && !pickHolds(n);
            if (left) pickedEntry = null;
            if (n === lastPage && !left) return;
            var entry = pickedEntry || chapterAt(n);
            if (n !== lastPage) {
                lastPage = currentPage = n;
                document.dispatchEvent(new CustomEvent('pdf2html-page-change', { detail: { page: n } }));
            }
            updateChapter(entry);
        }
        function sched() { if (!raf) raf = requestAnimationFrame(update); }
        track = sched;

        window.addEventListener('resize', sched);
        // Native pinch and pan can cross a page boundary without moving
        // the document scroller or changing a page's intersection with it.
        if (window.visualViewport) {
            window.visualViewport.addEventListener('scroll', sched, { passive: true });
            window.visualViewport.addEventListener('resize', sched);
        }
        // A scroll of several screens in one event is a jump made outside
        // this module; record where it left from. `currentPage` is still the
        // page before the jump here, because the tracker runs a frame later.
        var lastTop = container.scrollTop, lastLeft = container.scrollLeft;
        container.addEventListener('scroll', function () {
            var top = container.scrollTop;
            var left = asked && Math.abs(lastTop - asked.top) < 1 ? asked.page : null;
            followAsked();
            if (Math.abs(top - lastTop) > 2.5 * container.clientHeight && Date.now() > quietUntil) {
                var extent = documentModel.pageExtent(documentModel.page(currentPage));
                if (extent && extent.height) {
                    record({ page: currentPage, y: (lastTop - extent.top) / extent.height,
                        x: (lastLeft - extent.left) / extent.width, asked: left === currentPage ? left : null });
                    quietUntil = 0;
                }
            }
            lastTop = top;
            lastLeft = container.scrollLeft;
            sched();
        }, { passive: true });
        // A zoom can move the page well before it is complete, and its scroll
        // event is not a jump.
        document.addEventListener('pdf2html-rescaled', function () {
            lastTop = container.scrollTop;
            lastLeft = container.scrollLeft;
        });
        // Zoom and restores move content without a reliable scroll event.
        document.addEventListener('pdf2html-viewport-change', function () {
            quiet();
            sched();
            setTimeout(sched, 80);
            setTimeout(sched, 250);
        });
        sched();
    }

    // ------------------------------------------------------------------- resume
    // The page covering most of the viewport drives the library, URL and
    // opening raster. The top edge can still be on the preceding page, so
    // keep the actual two-axis anchor separately, as we do for jump history.
    var previewOrigin = null;
    function readingPosition() {
        var visible = documentModel.visiblePages();
        var page = askedPage() || documentModel.mostVisiblePage(visible);
        var a = documentModel.viewAnchor(visible);
        if (!page || !a) return null;
        return { page: page, anchor: { page: documentModel.pageNumber(a.page), y: a.y, x: a.x } };
    }
    function place() { return previewOrigin || readingPosition(); }
    function preview(active) {
        if (!active) previewOrigin = null;
        else if (!previewOrigin) previewOrigin = readingPosition();
    }

    // `#nameddest=section.3`, or the bare name as Chrome's own viewer also
    // takes it (`#section.3`): a section by its name inside the PDF.
    function sectionName(hash) {
        hash = String(hash || '');
        if (documentModel.pageNumberFromHash(hash)) return null;
        var match = hash.match(/[#&]nameddest=([^&]+)/i) || hash.match(/^#([^=&]+)$/);
        if (!match) return null;
        try { return decodeURIComponent(match[1]); } catch (_) { return match[1]; }
    }
    // Its page and point, or null. Only the daemon can look a name up.
    function findSection(name) {
        return core.daemon.fetch('/r/' + entryHash() + '/dest?name=' + encodeURIComponent(name))
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (d) {
                return d && documentModel.page(d.page)
                    ? { page: d.page, point: d.y == null ? null : { x: d.x || 0, y: d.y } } : null;
            }).catch(function () { return null; });
    }

    function mountResume() {
        var root = documentModel.container();
        if (!entryHash() || !root) return;
        var hashPage = documentModel.pageNumberFromHash(location.hash);
        if (!documentModel.page(hashPage)) hashPage = null;
        var section = hashPage ? null : sectionName(location.hash);
        // A tab that was loaded again returns to its own place. That is not
        // reading: the shared position stays until the reader moves.
        var own = hashPage ? null : core.ownPlace;
        if (own && !documentModel.page(own.page)) own = { page: documentModel.totalPages() };
        function stripHash() {
            history.replaceState(null, '', location.pathname + location.search);
        }

        // Merge the local copy and the daemon snapshot before writing. A
        // late read may refine where we landed, but never undo even a small
        // scroll on the same page. Check geometry too, since scroll events
        // can arrive a frame later.
        var pending = null, moved = false, resumed = false;
        var initialTop = root.scrollTop, initialLeft = root.scrollLeft;
        function leftLanding() {
            return root.scrollTop !== initialTop || root.scrollLeft !== initialLeft;
        }
        // A place can arrive late together with a zoom, which waits for its
        // page image. At the old size the document may end above the place:
        // land again once the zoom is there.
        var cutShort = null;
        function pageZoom() { return root.style.getPropertyValue('--pdf2html-zoom'); }
        document.addEventListener('pdf2html-viewport-change', function () {
            if (!cutShort || moved || pageZoom() === cutShort.zoom) return;
            var place = cutShort.place;
            cutShort = null;
            initialTop = root.scrollTop;
            initialLeft = root.scrollLeft;
            restore(place);
        });
        function restore(saved, late) {
            if (!saved || !documentModel.page(saved.page) || moved || previewOrigin || leftLanding()) return;
            if (pending) { pending = saved; return; }
            pending = saved;
            var tries = 0;
            (function go() {
                if (moved || previewOrigin || leftLanding()) { pending = null; return; }
                var a = pending.anchor;
                var pf = a && documentModel.page(a.page);
                var target = pf || documentModel.page(pending.page);
                if (!target.getBoundingClientRect().height && tries++ < 60) {
                    requestAnimationFrame(go);
                    return;
                }
                quiet();
                if (pf) documentModel.restoreViewAnchor({ page: pf, y: a.y, x: a.x });
                else if (hashPage || pending.page > 1) landPage(pending.page, false);
                else documentModel.scrollTo(0, 0);
                var atEnd = root.scrollTop + root.clientHeight >= root.scrollHeight - 1;
                cutShort = late && atEnd ? { place: pending, zoom: pageZoom() } : null;
                pending = null;
                initialTop = root.scrollTop;
                initialLeft = root.scrollLeft;
                document.dispatchEvent(new CustomEvent('pdf2html-viewport-change'));
            })();
        }
        if (hashPage) restore({ page: hashPage });
        else {
            if (location.hash) stripHash();
            if (!section) resume();
            else findSection(section).then(function (found) {
                section = null;
                if (!found) resume();
                else if (!moved && !previewOrigin && !leftLanding()) {
                    quiet();
                    if (!gotoPoint(found)) landPage(found.page, false);
                    document.dispatchEvent(new CustomEvent('pdf2html-viewport-change'));
                }
                schedule();
            });
        }
        function resume() {
            resumed = true;
            restore(own || documentState.get('position'));
            if (!own) documentState.onChange('position', function () { restore(documentState.get('position'), true); });
        }

        var timer = null, dirty = false;
        var savedTop = initialTop, savedLeft = initialLeft;
        // Where a refit left the page. Neither its scroll event nor a page
        // change that follows from it is reading.
        var refit = null;
        function refitted() { return !!refit && root.scrollTop === refit.top && root.scrollLeft === refit.left; }
        document.addEventListener('pdf2html-rescaled', function (e) {
            if (!e.detail.refit) return;
            refit = { top: root.scrollTop, left: root.scrollLeft };
            if (!moved) { initialTop = refit.top; initialLeft = refit.left; }
            if (!dirty) { savedTop = refit.top; savedLeft = refit.left; }
        });
        function flush() {
            if (timer) { clearTimeout(timer); timer = null; }
            if (pending || section || (!dirty && root.scrollTop === savedTop && root.scrollLeft === savedLeft)) return;
            // Nor is an open that waits for the daemon's place: saved now, the
            // old place would count as the newer one.
            if ((own || (resumed && !documentState.answered())) && !moved && !leftLanding()) return;
            var value = place();
            if (!value) return;
            dirty = false;
            savedTop = root.scrollTop;
            savedLeft = root.scrollLeft;
            documentState.set('position', value);
            // Clear an explicit link once the reader has left its landing.
            if (location.hash && (hashPage !== value.page || moved)) stripHash();
        }
        function schedule() {
            dirty = true;
            if (timer) clearTimeout(timer);
            timer = setTimeout(function () {
                timer = null;
                documentState.ready.then(flush);
            }, 120);
        }
        root.addEventListener('scroll', function () {
            if (previewOrigin || refitted()) return;
            refit = null;
            if (leftLanding()) moved = true;
            schedule();
        }, { passive: true });
        document.addEventListener('pdf2html-page-change', function () {
            if (!previewOrigin && !refitted()) schedule();
        });
        // A tab switch, reload or close can beat both the debounce and the
        // scroll event itself. Document state sends this with keepalive.
        window.addEventListener('pagehide', flush);
        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'hidden') flush();
        });
    }

    // Another place in the open document asked for by address: `#page=12` or
    // a named section typed or followed in this tab, or Back to an earlier
    // one. The window's own location, since the reader's copy (core.location)
    // stands still.
    function mountAddress() {
        window.addEventListener('hashchange', function () {
            var hash = window.location.hash;
            var page = /[#&]page=/i.test(hash) && documentModel.pageNumberFromHash(hash);
            if (page && page !== currentPage) gotoPage(page, false);
            var section = !page && sectionName(hash);
            if (section) findSection(section).then(function (found) {
                if (found) gotoDestination(found.page, found.point);
            });
        });
    }

    function init() {
        mountTracking();
        mountResume();
        mountAddress();
    }

    return {
        init: init,
        page: pageOnScreen,
        place: place,
        chapter: function () { return currentChapter; },
        entries: entries,
        chapterAt: chapterAt,
        chapterStarts: chapterStarts,
        chapterRange: chapterRange,
        chapterLabel: chapterLabel,
        chapterPage: function () { return chapterPage(pageOnScreen()); },
        gotoPage: gotoPage,
        stepPage: stepPage,
        gotoEntry: gotoEntry,
        gotoDestination: gotoDestination,
        back: back,
        forward: forward,
        remember: function () { remember(); },
        // The next scroll is not a jump to record (quick open's previews).
        quiet: quiet,
        preview: preview,
        gotoChapter: gotoChapter,
        gotoChapterBy: gotoChapterBy,
        marks: marks,
        markLetter: markLetter,
        setMark: setMark,
        gotoMark: gotoMark,
        clearMark: clearMark,
    };
}
