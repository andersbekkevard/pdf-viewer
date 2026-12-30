// Document structure, text shape, scroll geometry, and the raster lifecycle.
//
// The reader shell's page IDs are hexadecimal (`#pf1`, `#pfa`, …), while
// feature code deals in one-based page numbers. Keep that DOM translation in
// one place.
export function createDocumentModel(core) {
    var document = core.document;
    var window = core.window;
    var daemon = core.daemon;

    function container() { return document.getElementById('page-container'); }
    // Reader page frames are static. Keep the node list, never geometry:
    // offsets and dimensions still come from fresh rects after zoom/resize.
    var pagesCache = null, groups = null;
    function pages() {
        if (pagesCache) return pagesCache;
        var root = container();
        if (!root) return [];
        pagesCache = Array.prototype.slice.call(root.querySelectorAll('.pf'));
        if (pagesCache[0]?.parentElement?.classList.contains('pdf2html-pages')) {
            groups = root.querySelectorAll('.pdf2html-pages');
        }
        return pagesCache;
    }
    function totalPages() { return pages().length; }
    function page(pageNum) {
        if (!pageNum || pageNum < 1) return null;
        return document.getElementById('pf' + pageNum.toString(16));
    }
    function pageNumber(pf) {
        if (!pf || !pf.id) return null;
        var match = pf.id.match(/^pf([0-9a-f]+)$/i);
        return match ? parseInt(match[1], 16) : null;
    }
    function pageFromNode(node) {
        if (!node) return null;
        var element = node.nodeType === 1 ? node : node.parentElement;
        return element && element.closest ? element.closest('.pf') : null;
    }
    function pageNumberFromNode(node) { return pageNumber(pageFromNode(node)); }
    // `#pf1f` (outline and page links, location.hash) → 31, else null.
    // `#page=12` (the standard PDF fragment, decimal) → 12.
    function pageNumberFromHash(hash) {
        var h = String(hash || '');
        var match = h.match(/#pf([0-9a-f]+)$/i);
        if (match) return parseInt(match[1], 16);
        match = h.match(/[#&]page=(\d+)/i);
        return match ? parseInt(match[1], 10) : null;
    }

    // The shell's #outline, flattened in document order: one entry per
    // `a[href="#pfN"]`, carrying its target page and the point on it
    // when the PDF supplied one. A streaming cover can receive the
    // outline once the rest of the document has arrived.
    var outlineCache = null;
    function outline() {
        if (outlineCache) return outlineCache;
        var root = document.getElementById('outline');
        var links = root ? root.querySelectorAll('a[href^="#pf"]') : [];
        outlineCache = [];
        for (var i = 0; i < links.length; i++) {
            var page = pageNumberFromHash(links[i].getAttribute('href'));
            if (!page) continue;
            outlineCache.push({
                index: outlineCache.length,
                link: links[i],
                page: page,
                label: (links[i].textContent || '').replace(/\s+/g, ' ').trim(),
                dest: links[i].getAttribute('data-dest-detail'),
                point: readerPoint(links[i]),
            });
        }
        return outlineCache;
    }
    // Reader shells (daemon/reader.py) carry a destination as page px from
    // the page's top-left corner: `data-reader-dest='[page,"XYZ",x,y,null]'`.
    function readerPoint(link) {
        var raw = link.getAttribute('data-reader-dest');
        if (!raw) return null;
        try {
            var dest = JSON.parse(raw);
            return typeof dest[3] === 'number' ? { x: dest[2] || 0, y: dest[3] } : null;
        } catch (_) { return null; }
    }
    function pageContent(pageOrNumber) {
        var pf = typeof pageOrNumber === 'number' ? page(pageOrNumber) : pageOrNumber;
        return pf ? pf.querySelector('.pc') : null;
    }
    function pageText(pageNum) {
        var pc = pageContent(pageNum);
        if (!pc) return '';
        var lines = pc.querySelectorAll('.t');
        if (!lines.length) return (pc.textContent || '').trim();
        var out = [];
        for (var i = 0; i < lines.length; i++) {
            var text = (lines[i].textContent || '').trim();
            if (text) out.push(text);
        }
        return out.join('\n');
    }
    // Where the text of a page starts or ends. On a page without any (a figure,
    // a scan not yet read) around what may still come.
    function pageTextBoundaryPosition(pageNum, towardsStart) {
        var pf = page(pageNum), pc = pageContent(pageNum);
        if (!pc) return null;
        var walker = document.createTreeWalker(pc, window.NodeFilter.SHOW_TEXT);
        var node, pick = null;
        while ((node = walker.nextNode())) {
            if (!node.nodeValue || node.nodeValue.length === 0) continue;
            pick = node;
            if (towardsStart) break;
        }
        if (!pick) return { node: pf, offset: towardsStart ? 0 : pf.childNodes.length };
        return { node: pick, offset: towardsStart ? 0 : pick.nodeValue.length };
    }
    function firstAt(nodes, top, lo, hi) {
        while (lo < hi) {
            var mid = (lo + hi) >> 1;
            if (nodes[mid].getBoundingClientRect().bottom < top) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }
    function visiblePages() {
        var root = container();
        if (!root) return [];
        var rootRect = root.getBoundingClientRect();
        // Pages form one vertical column. Walk the visible run, never
        // forcing layout reads for every preceding page of a long book.
        var all = pages(), found = [];
        var lo = 0, hi = all.length;
        // Don't force Chrome to lay out a skipped group for each probe.
        if (groups) {
            var group = groups[firstAt(groups, rootRect.top, 0, groups.length)];
            if (!group) return [];
            lo = pageNumber(group.firstElementChild) - 1;
            hi = pageNumber(group.lastElementChild);
        }
        lo = firstAt(all, rootRect.top, lo, hi);
        for (var i = lo; i < all.length; i++) {
            if (all[i].getBoundingClientRect().top > rootRect.bottom) break;
            found.push(all[i]);
        }
        return found;
    }

    // Scroll geometry. Zoom lives on the `.pf` pages, never on the scroller,
    // so #page-container's scrollTop/clientHeight are screen pixels — the
    // same unit as getBoundingClientRect. A zoomed page's own offsetTop /
    // offsetHeight are in page-local units instead, so page positions are
    // always derived from rects here; feature code must not read `offset*`
    // on a `.pf` (ADR 0012).
    function pageExtent(pf) {
        var root = container();
        if (!root || !pf) return null;
        var rootRect = root.getBoundingClientRect();
        var rect = pf.getBoundingClientRect();
        var top = rect.top - rootRect.top - root.clientTop + root.scrollTop;
        var left = rect.left - rootRect.left - root.clientLeft + root.scrollLeft;
        return { top: top, bottom: top + rect.height, left: left, width: rect.width, height: rect.height };
    }
    // Smooth scrolls run here and not in Chromium. There a jump during one
    // (Space, then a page key) lands up to a screen away: the part of the
    // animation that this thread has not heard of yet is added to it. A jump
    // ends the glide, and so does anything else that moves the page (Vimium,
    // the wheel).
    var glide = null;         // {to, seen}: where it ends, where its last step left the page
    function jumpTo(root, top, left) {
        glide = null;
        root.scrollTo(left === undefined ? { top: top, behavior: 'instant' } : { top: top, left: left, behavior: 'instant' });
    }
    function gliding(root) { return !!glide && Math.abs(root.scrollTop - glide.seen) < 1; }
    function glideTo(root, to) {
        var from = root.scrollTop, delta = to - from;
        if (Math.abs(delta) < 1 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { jumpTo(root, to); return; }
        // One that takes over from another is already at speed.
        var running = gliding(root), mine = glide = { to: to, seen: from };
        var started = window.performance.now(), duration = Math.min(400, 16 * Math.sqrt(Math.abs(delta)));
        window.requestAnimationFrame(function step(now) {
            if (glide !== mine) return;
            if (!gliding(root)) { glide = null; return; }
            var part = Math.min(1, Math.max(0, now - started) / duration), rest = 1 - part;
            var eased = !running && part < 0.5 ? 2 * part * part : 1 - (running ? 1 : 2) * rest * rest;
            root.scrollTo({ top: from + delta * eased, behavior: 'instant' });
            mine.seen = root.scrollTop;
            if (part < 1) window.requestAnimationFrame(step);
            else glide = null;
        });
    }
    // A smooth scroll across many pages mounts and renders every page it
    // passes, and each of its steps looks like a jump of its own; past a few
    // screens, jump.
    function isNear(root, delta) { return Math.abs(delta) <= 3 * root.clientHeight; }
    function scrollBy(delta, smooth) {
        var root = container(), to = root.scrollTop + delta;
        if (smooth && isNear(root, delta)) glideTo(root, to);
        else jumpTo(root, to);
    }
    // Bring a box beside the window, or under the open sidebar, a little way inside.
    var INSIDE = 40;
    function scrollAcrossTo(rect) {
        var root = container(), box = root.getBoundingClientRect();
        var sidebar = document.getElementById('sidebar');
        var left = Math.max(box.left, sidebar ? sidebar.getBoundingClientRect().right : 0);
        var toLeft = rect.left - left, toRight = rect.right - box.left - root.clientWidth;
        if (toLeft < 0) root.scrollLeft += toLeft - INSIDE;
        else if (toRight > 0) root.scrollLeft += Math.min(toRight + INSIDE, toLeft - INSIDE);
    }
    // A screen from where the page is going: Space again before it is there.
    function scrollOn(delta) {
        var root = container(), end = root.scrollHeight - root.clientHeight;
        glideTo(root, Math.max(0, Math.min(end, (gliding(root) ? glide.to : root.scrollTop) + delta)));
    }
    // Put the page's top `lead` px below the viewport top. Scrolling to an
    // offset bypasses scroll-padding, unlike scrollIntoView, which would park
    // the page inside the scrolloff band (mid-screen when pinned).
    function scrollToPage(pf, lead, smooth) {
        var root = container();
        var extent = pageExtent(pf);
        if (!root || !extent) return false;
        var top = Math.max(0, extent.top - (lead || 0));
        var near = isNear(root, top - root.scrollTop);
        if (smooth && near) scrollBy(top - root.scrollTop, true);
        else jumpTo(root, top);
        if (!near && readerJumped) readerJumped('page');
        return true;
    }
    // Put a point `y` page px down the page `lead` px below the viewport top.
    // Page px are the frame's own CSS px, so the page's rendered height over
    // its declared height converts them to scroller px at any zoom.
    function scrollToPagePoint(pf, y, lead) {
        var root = container();
        var extent = pageExtent(pf);
        var declared = pf ? parseFloat(pf.style.height) : 0;
        if (!root || !extent || !declared) return false;
        var offset = Math.max(0, Math.min(declared, y)) * extent.height / declared;
        var far = Math.abs(extent.top + offset - root.scrollTop) > root.clientHeight;
        jumpTo(root, Math.max(0, extent.top + offset - (lead || 0)));
        if (far && readerJumped) readerJumped('point');
        return true;
    }
    // The page covering most of the viewport (one-based), or null.
    function mostVisiblePage(candidates) {
        var root = container();
        if (!root) return null;
        var box = root.getBoundingClientRect();
        var top = box.top, bottom = box.bottom;
        var view = window.visualViewport;
        if (view && view.scale > 1) {
            // A pinch may show just the lower page of a two-page spread.
            top = Math.max(top, view.offsetTop);
            bottom = Math.min(bottom, view.offsetTop + view.height);
        }
        var list = !candidates || candidates === pages() ? visiblePages() : candidates;
        var best = null, bestOverlap = 0;
        for (var i = 0; i < list.length; i++) {
            var rect = list[i].getBoundingClientRect();
            var overlap = Math.min(rect.bottom, bottom) - Math.max(rect.top, top);
            if (overlap > bestOverlap) { bestOverlap = overlap; best = list[i]; }
        }
        return best ? pageNumber(best) : null;
    }
    // Reading position as the page under the pointer or top-left corner and
    // how far into it, in fractions of the page. Fractions survive anything
    // that rescales pages.
    function viewAnchor(visible, point) {
        var root = container();
        if (!root) return null;
        var all = visible || visiblePages();
        var box = point && root.getBoundingClientRect();
        var x = point ? point.x - box.left - root.clientLeft : 0;
        var y = point ? point.y - box.top - root.clientTop : 0;
        for (var i = 0; i < all.length; i++) {
            var extent = pageExtent(all[i]);
            if (extent.bottom <= root.scrollTop + y && (!point || i + 1 < all.length)) continue;
            return {
                page: all[i],
                y: (root.scrollTop + y - extent.top) / extent.height,
                x: extent.width ? (root.scrollLeft + x - extent.left) / extent.width : 0,
                screenX: x, screenY: y,
            };
        }
        return null;
    }
    function restoreViewAnchor(anchor, rescaling) {
        var root = container();
        if (!root || !anchor) return;
        var extent = pageExtent(anchor.page);
        if (!extent) return;
        var top = extent.top + anchor.y * extent.height - (anchor.screenY || 0);
        var far = Math.abs(top - root.scrollTop) > root.clientHeight;
        jumpTo(root, top, extent.left + anchor.x * extent.width - (anchor.screenX || 0));
        if (far && !rescaling && readerJumped) readerJumped('return');
    }

    // A reader page whose text has not arrived yet (overlay-readertext.js).
    function isTextPending(pf) { return !!pf && pf.hasAttribute('data-reader-pending'); }

    function mountRasterLifecycle() {
        var root = container();
        if (root) return mountReaderRasters(root);
    }

    // Normal pages use one lossless image. Oversized pages use PDFium tiles
    // covering the visible region at the same device resolution.
    var NEAR_MARGIN = '100% 0px 200% 0px', KEEP_MARGIN = '300% 0px';
    // Keep a source even when empty. Chromium can otherwise leave a newly
    // unskipped content-visibility image without a layout box (docs/reader.md).
    var PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    var MAX_REQUESTS = 3, ZOOM_SETTLE_MS = 64, ZOOM_BURST_MS = 180;
    var TILE_SIZE = 1024;  // daemon/pdfium_doc.py RASTER_TILE_SIZE

    function mountReaderRasters(root) {
        var entries = new Map();
        var order = [];
        var active = new Set();
        var visible = new Set();
        var hints = new Set(), hintTimer = null;
        var zoomCache = new Map();
        var pendingScale = null;
        // A zoom that waits for its images shows the old size, or the old
        // pixels stretched. The class says so to scripts/drive.
        function setPendingScale(batch) {
            pendingScale = batch;
            if (batch) root.classList.add('pdf2html-zoom-pending');
            else root.classList.remove('pdf2html-zoom-pending');
        }
        // Reuse the decoded images a jump or zoom just left. Limit both
        // the number of surfaces and the decoded memory (64 MB at 4 B/px).
        // Tiles, ordinary scrolling, hidden tabs and speculative images
        // never populate this cache. Keys include the revision and width.
        var recent = new Map(), recentPixels = 0;
        var MAX_RECENT_PIXELS = 16000000, MAX_RECENT_IMAGES = 4, MAX_SAVED_PIXELS = 24000000;
        var deferredZoom = 0, nearTimer = null;
        function delayNeighbors(ms) {
            if (nearTimer) window.clearTimeout(nearTimer);
            nearTimer = ms ? window.setTimeout(function () { nearTimer = null; schedule(); }, ms) : null;
        }
        var holdUntil = 0, holdTimer = null, pumpQueued = false;
        var viewport = window.visualViewport;
        var scale = currentScale(), density = pixelRatio();
        var lastScaleAt = -Infinity, densityTimer = null;

        // Browser magnification can change the visual viewport without
        // changing devicePixelRatio (e.g. a tab already magnified at load).
        function pixelRatio() {
            return (window.devicePixelRatio || 1) * (viewport?.scale || 1);
        }
        function currentScale() {
            var zoom = parseFloat(root.style.getPropertyValue('--pdf2html-zoom')) || 1;
            return zoom * pixelRatio();
        }
        function wantedWidth(entry) {
            return Math.max(1, Math.ceil(entry.cssWidth * scale));
        }
        function tiled(entry, width) {
            // Above the reusable image budget most of a magnified page
            // is off screen. Keep the last full-page image as cover and
            // decode only the visible tiles for the new size.
            var limit = viewport?.scale > 1.001 ? 8000000 : MAX_RECENT_PIXELS;
            return width > entry.maxWidth || width * width * entry.pageHeight / entry.pageWidth > limit;
        }
        // Keep the parent of a ready sheet hit-testable on the first
        // frame after a jump. There is no need for a relational CSS
        // selector that Blink must revisit on every raster state update.
        var mounted = new Map();
        function updateState(entry) {
            var state = 'unloaded';
            if (entry.tiled) {
                if (entry.tiles.size) {
                    var tiles = Array.from(entry.tiles.values());
                    state = tiles.every(function (tile) { return tile.shown; }) ? 'ready' :
                        tiles.some(function (tile) { return tile.failed; }) ? 'error' : 'loading';
                }
            } else if (entry.near || entry.kept) {
                state = entry.shown ? 'ready' : entry.failed ? 'error' : entry.near ? 'loading' : 'unloaded';
            }
            if (state === entry.state) return;
            if (groups && (state === 'ready' || entry.state === 'ready')) {
                var group = entry.page.parentElement;
                var count = (mounted.get(group) || 0) + (state === 'ready' ? 1 : -1);
                mounted.set(group, count);
                if (count <= 1) group.classList.toggle('pdf2html-mounted', count > 0);
            }
            entry.state = state;
            entry.page.dataset.pdf2htmlRasterState = state;
        }

        // Blink snaps the frame before applying native pinch magnification.
        // Keep the image's box at that same origin. At exactly half a pixel,
        // a second round-up of the image itself would shift it a full pixel.
        function snapInset(value) {
            return Math.min(0.5 - 1 / 64, Math.round(value) - value) + 'px';
        }
        // On fractional displays a rounded CSS origin can lie halfway
        // between device pixels. Chrome on Mac can then sample different
        // rows of the same glyph from opposite sides of that boundary.
        // Snap in the scrolling layer, before Chrome applies its scroll.
        // All tiles on a page must use the same correction.
        // Browser magnification can create this fraction on Retina too.
        function fractionalDensity() { return density % 1 !== 0; }
        function rasterShift(rect) {
            function offset(value) {
                var origin = Math.round(value);
                return (Math.round(origin * density) / density - origin) + 'px';
            }
            return offset(rect.left + root.scrollLeft) + ' ' + offset(rect.top + root.scrollTop);
        }
        function alignPages() {
            if (!fractionalDensity()) return;
            // Resizing or opening the sidebar can move centered pages
            // without changing zoom. Read before writing, only for images
            // still in use. syncTiles handles the visible tile grids.
            var moves = [];
            order.forEach(function (entry) {
                if (entry.shown) moves.push([entry.img, rasterShift(entry.page.getBoundingClientRect())]);
            });
            moves.forEach(function (move) { move[0].style.translate = move[1]; });
        }
        // Keep the text and scroll geometry in CSS coordinates, but paint
        // each bitmap one-to-one at an integer origin on the device grid.
        // Size each image from its bitmap before translating it. Styling
        // an image at the page size and correcting only with a transform can
        // still cause Chromium to resample at its original layout size.
        function sizeImage(surface) {
            // Cancel CSS page zoom for the raster alone. Whole CSS pixel
            // layout dimensions keep Blink from rounding its two edges
            // differently. Ordinary scrolling needs no image style changes.
            var style = surface.img.style;
            var ratio = density;
            if (surface.page) {
                var magnified = viewport?.scale > 1;
                var rect = magnified || fractionalDensity() ? surface.page.getBoundingClientRect() : null;
                style.translate = fractionalDensity() ? rasterShift(rect) : '';
                style.left = magnified ? snapInset(rect.left) : '';
                style.top = magnified ? snapInset(rect.top) : '';
            }
            var w = Math.ceil(surface.pixelWidth / ratio);
            var h = Math.ceil(surface.pixelHeight / ratio);
            style.zoom = String(ratio / scale);
            style.width = w + 'px';
            style.height = h + 'px';
            // Blink already snaps the origin. A second half-pixel shift
            // can split glyphs across adjacent samples on a Retina display.
            var dx = (surface.x || 0) / ratio, dy = (surface.y || 0) / ratio;
            var sx = surface.pixelWidth / (w * ratio), sy = surface.pixelHeight / (h * ratio);
            style.transform = 'matrix(' + sx + ',0,0,' + sy + ',' + dx + ',' + dy + ')';
        }
        function setVisible(entry, on) {
            if (entry.visible !== on) deferredZoom = 0;
            entry.visible = on;
            if (on) visible.add(entry); else visible.delete(entry);
            if (on) entry.retain = false;
            // A one-page turn and return can reuse the prior zoom step.
            // Release it when leaving the neighborhood or preparing another.
            if (!on && !entry.kept) discardZoom(entry);
        }

        // Off-screen images decode before the visible image receives their
        // source. Embedded pages get a blob URL through the extension bridge.
        function removeReadingPreview(job) {
            if (!job.reading) return;
            var { image, label } = job.reading;
            image.remove();
            label.remove();
            daemon.release(image.src);
            job.reading = null;
        }
        function drop(job) {
            removeReadingPreview(job);
            if (job.backdrop) job.backdrop.style.background = '';
            if (job.abort) job.abort.abort();
            var src = job.src || job.image.src;
            job.image.removeAttribute('src');
            if (src && src !== job.url) daemon.release(src);
        }
        function cancel(surface) {
            if (!surface.job) return;
            var job = surface.job;
            surface.job = null;
            active.delete(surface);
            drop(job);
        }
        function takeRecent(url) {
            var job = recent.get(url);
            if (!job) return null;
            recent.delete(url);
            recentPixels -= job.pixels;
            return job;
        }
        function remember(item, backdrop) {
            var pixels = item.pixels;
            var old = takeRecent(item.url);
            if (old) drop(old);
            var saved = recentPixels + pixels;
            zoomCache.forEach(function (item) { saved += item.pixels; });
            if (saved > MAX_SAVED_PIXELS) discardZoom();
            while (recent.size >= MAX_RECENT_IMAGES || recentPixels + pixels > MAX_RECENT_PIXELS) {
                drop(takeRecent(recent.keys().next().value));
            }
            if (backdrop) {
                // Panning can reveal a new tile before the network catches
                // up. Reuse the same bounded return image underneath it.
                item.backdrop = backdrop;
                item.backdrop.style.background = 'url("' + item.src + '") 0 0 / 100% 100% no-repeat';
            }
            recent.set(item.url, item);
            recentPixels += pixels;
        }
        function retain(entry, underTiles) {
            entry.retain = false;
            if (!entry.shown || !entry.placeholder || document.hidden) return;
            var pixels = entry.pixelWidth * entry.pixelHeight;
            if (!pixels || pixels > MAX_RECENT_PIXELS) return;
            var url = entry.base + entry.width + '.png';
            remember({ url: url, image: entry.img, src: entry.img.src, pixels: pixels },
                underTiles ? entry.placeholder : null);
            entry.img.replaceWith(entry.placeholder);
            entry.img = entry.placeholder;
            entry.placeholder = null;
            entry.shown = false;
        }
        function clear(surface) {
            cancel(surface);
            if (surface.retain) retain(surface);
            if (surface.shown) {
                var src = surface.img.getAttribute('src');
                surface.img.setAttribute('src', PLACEHOLDER);
                if (src && src.indexOf('blob:') === 0) daemon.release(src);
            }
            surface.shown = surface.failed = false;
        }
        function clearTiles(entry) {
            if (entry.cover) {
                cancel(entry.cover);
                entry.cover = null;
            }
            entry.tiles.forEach(function (tile) {
                clear(tile);
                tile.img.remove();
            });
            entry.tiles.clear();
        }
        function show(surface, entry, job) {
            surface.pixelWidth = job.image.naturalWidth;
            surface.pixelHeight = job.image.naturalHeight;
            // Use the image we already decoded. Assigning its URL to a
            // second element can leave a placeholder for another frame.
            // Keep the page's data attributes and the text layer intact.
            var previous = surface.img;
            if (job.backdrop) job.backdrop.style.background = '';
            if (surface === entry) entry.placeholder = previous;
            else {
                job.image.style.left = previous.style.left;
                job.image.style.top = previous.style.top;
                job.image.style.translate = previous.style.translate;
            }
            for (var attribute of previous.attributes) {
                if (attribute.name !== 'src' && attribute.name !== 'style') {
                    job.image.setAttribute(attribute.name, attribute.value);
                }
            }
            previous.replaceWith(job.image);
            surface.img = job.image;
            sizeImage(surface);
            surface.shown = true;
            // Its native load event fired offscreen, outside the document.
            surface.img.dispatchEvent(new window.Event('pdf2html-raster-ready', { bubbles: true }));
        }
        function discardZoom(entry) {
            zoomCache.forEach(function (candidate, url) {
                if (entry && entry !== candidate.entry) return;
                zoomCache.delete(url);
                cancel(candidate);
                if (candidate.decoded) drop(candidate.decoded);
            });
        }
        function start(surface, entry, url, width, height) {
            var ready = daemon && daemon.takeImage && daemon.takeImage(url);
            var partial = ready?.figuresPending ? ready : null;
            if (partial) ready = null;
            var image = ready ? ready.image : new window.Image();
            var job = { url: url, image: image, src: null, abort: null };
            surface.job = job;
            active.add(surface);
            if (partial) {
                // The ordinary image request still owns this slot. A reading
                // preview can never signal ready, enter the reuse cache or
                // survive cancellation. It uses the same device pixel grid.
                partial.decoded.then(function (ok) {
                    var preview = partial.image;
                    if (!ok || surface !== entry || surface.job !== job ||
                            preview.naturalWidth !== width || preview.naturalHeight < height) {
                        if (preview.src) daemon.release(preview.src);
                        return;
                    }
                    preview.className = 'bi';
                    preview.alt = '';
                    preview.dataset.readerPreview = '';
                    sizeImage({ img: preview, page: entry.page, pixelWidth: width, pixelHeight: preview.naturalHeight });
                    var label = document.createElement('div');
                    label.className = 'pdf2html-loading-figures';
                    label.setAttribute('role', 'status');
                    label.textContent = 'Loading figures…';
                    job.reading = { image: preview, label: label };
                    entry.img.after(preview);
                    document.body.appendChild(label);
                    preview.dispatchEvent(new window.Event('pdf2html-reading-preview', { bubbles: true }));
                });
            }
            function finish(ok) {
                if (surface.job !== job) return;
                removeReadingPreview(job);
                surface.job = null;
                active.delete(surface);
                if (ok && image.naturalWidth >= width && image.naturalHeight >= height) {
                    if (surface === entry.cover) {
                        job.pixels = image.naturalWidth * image.naturalHeight;
                        surface.loaded = true;
                        if (document.hidden || job.pixels > MAX_RECENT_PIXELS) drop(job);
                        else remember(job, entry.img);
                    } else if (surface.preview) surface.decoded = job;
                    else show(surface, entry, job);
                } else {
                    surface.failed = true;
                    drop(job);
                    // An image loads outside the document, so its own error
                    // event reaches nobody there.
                    entry.page.dispatchEvent(new window.Event('pdf2html-raster-failed', { bubbles: true }));
                }
                updateState(entry);
                schedule();
            }
            function load(src) {
                job.src = src;
                image.src = src;
                (image.decode ? image.decode() : new Promise(function (ok, fail) {
                    image.onload = ok;
                    image.onerror = fail;
                })).then(function () { finish(true); }, function () {
                    finish(image.complete && image.naturalWidth > 0);
                });
            }
            if (ready) {
                job.initial = true;
                job.abort = ready.abort;
                ready.decoded.then(function (ok) {
                    if (surface.job !== job) return;
                    job.src = image.src;
                    if (ok) { finish(true); return; }
                    // Speculation failed. Use the ordinary request once.
                    cancel(surface);
                    start(surface, entry, url, width, height);
                });
                return;
            }
            if (!daemon || !daemon.embedded) { load(url); return; }
            job.abort = new window.AbortController();
            daemon.image(url, job.abort.signal).then(function (src) {
                if (surface.job !== job) { daemon.release(src); return; }
                load(src);
                // A zoom can need several rows of tiles. Refill each
                // transfer slot while Chrome decodes the previous tile.
                // The batch still owns the job until every decode passes.
                if (surface.zoomTile) {
                    active.delete(surface);
                    schedule();
                }
            }, function () { finish(false); });
        }

        // A tab opened already zoomed in has no previous full-size raster
        // to keep under the tiles. Get a bounded overview in the same
        // queue, so moving around doesn't wait on newly exposed tiles.
        // The daemon preloads this width when it knows the saved zoom.
        function queueCover(entry, wanted) {
            if (!entry.visible || entry.img.style.background || document.hidden) return;
            var cover = entry.cover || (entry.cover = {});
            // An evicted overview must not start a cycle of reloading
            // other visible overviews when many thin sheets fit at once.
            if (cover.job || cover.failed || cover.loaded) return;
            var width = Math.max(1, Math.min(entry.maxWidth,
                Math.floor(Math.sqrt(2000000 * entry.pageWidth / entry.pageHeight))));
            var url = entry.base + width + '.png';
            var saved = takeRecent(url);
            if (saved) {
                cover.loaded = true;
                remember(saved, entry.img);
                return;
            }
            wanted.push({ surface: cover, entry: entry, url: url, width: width,
                height: Math.floor(entry.pageHeight * (width / entry.pageWidth)), rank: -1 });
        }

        // Compute the same exact crop both while preparing a zoom and
        // when adding the decoded tiles to the page.
        function tileGrid(entry, box, width, ratio, rect) {
            rect = rect || entry.page.getBoundingClientRect();
            var height = Math.ceil(entry.pageHeight * (width / entry.pageWidth));
            var vx = viewport?.offsetLeft || 0, vy = viewport?.offsetTop || 0;
            var originX = Math.round((Math.round(rect.left) - vx) * ratio);
            var originY = Math.round((Math.round(rect.top) - vy) * ratio);
            var left = Math.max(0, Math.max(0, box.left - vx) * ratio - originX);
            var top = Math.max(0, Math.max(0, box.top - vy) * ratio - originY);
            var right = Math.min(width, Math.min(viewport?.width || Infinity, box.right - vx) * ratio - originX);
            var bottom = Math.min(height, Math.min(viewport?.height || Infinity, box.bottom - vy) * ratio - originY);
            var grid = new Map();
            if (left >= right || top >= bottom) return grid;
            for (var row = Math.floor(top / TILE_SIZE); row < Math.ceil(bottom / TILE_SIZE); row++) {
                for (var column = Math.floor(left / TILE_SIZE); column < Math.ceil(right / TILE_SIZE); column++) {
                    var key = column + '/' + row;
                    var x = column * TILE_SIZE, y = row * TILE_SIZE;
                    grid.set(key, { x: x, y: y, width: Math.min(TILE_SIZE, width - x), height: Math.min(TILE_SIZE, height - y),
                        url: entry.base + width + '/tile/' + key + '.png' });
                }
            }
            return grid;
        }
        function syncTiles(entry, box) {
            if (!entry.visible) { clearTiles(entry); return; }
            var rect = entry.page.getBoundingClientRect();
            var grid = tileGrid(entry, box, entry.width, density, rect);
            entry.tiles.forEach(function (tile, key) {
                if (grid.has(key)) return;
                clear(tile);
                tile.img.remove();
                entry.tiles.delete(key);
            });
            grid.forEach(function (tile, key) {
                if (entry.tiles.has(key)) return;
                var img = tile.img = document.createElement('img');
                img.className = 'bi pdf2html-raster-tile';
                img.alt = '';
                img.src = PLACEHOLDER;
                entry.img.after(img);
                entry.tiles.set(key, tile);
            });
            // The compositor snaps the page origin before applying pinch
            // magnification. Match that origin for every tile in the grid.
            var left = snapInset(rect.left);
            var top = snapInset(rect.top);
            var shift = fractionalDensity() ? rasterShift(rect) : '';
            entry.tiles.forEach(function (tile) {
                tile.img.style.left = left;
                tile.img.style.top = top;
                tile.img.style.translate = shift;
            });
        }

        // Zoom is a single frame change. Measure the exact destination with
        // real page geometry, but keep the old layout and decoded pixels on
        // screen until the whole new viewport (including tiles) is ready.
        // A scroll during decoding changes the required pages. Measure again
        // at commit, rather than restoring a stale scroll position.
        function releaseBatch(images) {
            images.forEach(function (item) {
                cancel(item);
                if (item.decoded) drop(item.decoded);
            });
            images.clear();
        }
        function planScale(batch) {
            var undo = !batch.applied && batch.measure && batch.measure();
            var next = currentScale();
            if (next === scale && pixelRatio() === density) {
                setPendingScale(null);
                releaseBatch(batch.images);
                if (batch.restore) root.classList.remove('pdf2html-zoom-moving');
                if (batch.complete) batch.complete(true);
                schedule();
                return;
            }
            var box = root.getBoundingClientRect();
            var landing = visiblePages();
            var needed = new Map();
            var waiting = false;
            function need(entry, url, width, height, zoomTile) {
                var item = batch.images.get(url);
                if (item) batch.images.delete(url);
                else {
                    var preview = zoomCache.get(url);
                    if (preview && (preview.job || preview.decoded)) {
                        item = preview;
                        zoomCache.delete(url);
                    } else {
                        item = { preview: true, zoomTile: zoomTile, decoded: takeRecent(url) };
                    }
                    item.entry = entry;
                    item.url = url;
                    item.width = width;
                    item.height = height;
                }
                needed.set(url, item);
                if (!item.decoded) waiting = true;
            }
            landing.forEach(function (pf) {
                var entry = entries.get(pf);
                if (!entry) return;
                var width = Math.max(1, Math.ceil(entry.cssWidth * next));
                if (tiled(entry, width)) {
                    tileGrid(entry, box, width, pixelRatio()).forEach(function (tile) {
                        need(entry, tile.url, tile.width, tile.height, true);
                    });
                } else if (entry.width !== width || !entry.shown) {
                    need(entry, entry.base + width + '.png', width,
                        Math.floor(entry.pageHeight * (width / entry.pageWidth)));
                }
            });
            releaseBatch(batch.images);
            batch.images = needed;
            if (waiting) {
                if (undo && batch.interactive && landing.length && landing.every(function (pf) {
                    var entry = entries.get(pf);
                    return entry?.shown || (entry?.tiled && entry.img.style.background);
                })) {
                    // Keys and pinch change geometry immediately. Only use
                    // a temporary scale when every newly visible page has
                    // pixels. Keep one rollback for the whole key burst.
                    batch.restore = batch.restore || undo;
                    batch.applied = true;
                    root.classList.add('pdf2html-zoom-moving');
                } else if (undo) undo();
                schedule();
                return;
            }
            setPendingScale(null);
            if (batch.restore) root.classList.remove('pdf2html-zoom-moving');
            rescale(needed, landing);
            releaseBatch(needed);
            if (batch.complete) batch.complete(true);
        }
        changeZoom = function (measure, complete, interactive) {
            var restore = pendingScale?.restore;
            if (pendingScale) releaseBatch(pendingScale.images);
            if (restore && !interactive) {
                restore();
                root.classList.remove('pdf2html-zoom-moving');
                restore = null;
            }
            deferredZoom = 0;
            var now = Date.now();
            // The first step starts immediately. Only postpone new network
            // work during repeats. An already decoded size is always instant.
            holdUntil = interactive === 'pinch' ? now + 32 :
                now - lastScaleAt < ZOOM_BURST_MS ? now + ZOOM_SETTLE_MS : 0;
            lastScaleAt = now;
            setPendingScale({ measure: measure, complete: complete, interactive: interactive,
                restore: restore, images: new Map() });
            planScale(pendingScale);
        };
        function advanceScale(batch) {
            var pending = false;
            for (var item of batch.images.values()) {
                if (item.failed) {
                    setPendingScale(null);
                    releaseBatch(batch.images);
                    if (batch.restore) {
                        batch.restore();
                        root.classList.remove('pdf2html-zoom-moving');
                    }
                    if (batch.complete) batch.complete(false);
                    schedule();
                    return;
                }
                if (item.decoded) continue;
                pending = true;
                if (item.job) continue;
                if (active.size >= MAX_REQUESTS) {
                    var victim = Array.from(active).find(function (s) {
                        return !s.visible && batch.images.get(s.url) !== s;
                    });
                    if (!victim) break;
                    cancel(victim);
                }
                start(item, item.entry, item.url, item.width, item.height);
            }
            if (!pending) planScale(batch);
        }
        // Work in order of visibility, then distance from the first visible page.
        function pump() {
            pumpQueued = false;
            var now = Date.now();
            if (pendingScale && now < holdUntil) {
                if (!holdTimer) holdTimer = window.setTimeout(function () { holdTimer = null; pump(); }, holdUntil - now);
                return;
            }
            if (pendingScale) { advanceScale(pendingScale); return; }
            var anchor = order.findIndex(function (entry) { return entry.visible; });
            var box = root.getBoundingClientRect();
            var wanted = [];
            order.forEach(function (entry, index) {
                if (entry.tiled) {
                    // Keep all committed tiles intact during a moving pinch.
                    if (density !== pixelRatio()) return;
                    if (entry.visible || entry.tiles.size) syncTiles(entry, box);
                    if (entry.visible) queueCover(entry, wanted);
                    updateState(entry);
                    entry.tiles.forEach(function (tile) {
                        if (!tile.shown && !tile.failed && !tile.job) {
                            wanted.push({ surface: tile, entry: entry, url: tile.url, width: tile.width, height: tile.height, rank: -1 });
                        }
                    });
                } else if ((entry.near || hints.has(entry)) && !entry.shown && !entry.failed && !entry.job) {
                    var url = entry.base + entry.width + '.png';
                    if (recent.has(url)) {
                        if (entry.visible || entry.near) {
                            show(entry, entry, takeRecent(url));
                            updateState(entry);
                        }
                        return;
                    }
                    wanted.push({ surface: entry, entry: entry, url: url,
                        width: entry.width, height: Math.floor(entry.pageHeight * (entry.width / entry.pageWidth)),
                        rank: entry.visible ? -1 : hints.has(entry) ? 0 : 1 + Math.abs(index - anchor) });
                }
            });
            wanted.sort(function (a, b) { return a.rank - b.rank; });
            for (var i = 0; i < wanted.length; i++) {
                var item = wanted[i];
                // Keep the first transfer clear of offscreen image traffic.
                // Actual visible pages and explicit destinations still start
                // together. Finishing or cancelling that transfer pumps again.
                if (item.rank > 0 && (nearTimer || Array.from(active).some(function (s) { return s.job?.initial; }))) break;
                if (active.size >= MAX_REQUESTS) {
                    if (item.rank >= 0) break;
                    var victim = Array.from(active).find(function (surface) {
                        return surface.preview || (surface.page && !surface.visible);
                    });
                    if (!victim) break;
                    cancel(victim);
                }
                start(item.surface, item.entry, item.url, item.width, item.height);
            }
            if (!active.size && deferredZoom) prepareZoom(deferredZoom);
        }
        function schedule() {
            if (pumpQueued) return;
            pumpQueued = true;
            Promise.resolve().then(pump);
        }

        function rescale(prepared, landing) {
            if (hints.size) readerHint(null);
            scale = currentScale();
            density = pixelRatio();
            // Do not paint neighbors at each intermediate size.
            delayNeighbors(ZOOM_SETTLE_MS);
            visible.forEach(function (entry) {
                if (!landing.includes(entry.page)) setVisible(entry, false);
            });
            landing.forEach(function (pf) {
                var entry = entries.get(pf);
                if (!entry) return;
                entry.near = entry.kept = true;
                setVisible(entry, true);
            });
            order.forEach(function (entry) {
                var width = wantedWidth(entry);
                clearTiles(entry);
                var useTiles = tiled(entry, width);
                if (width === entry.width && useTiles === entry.tiled && (entry.shown || !entry.visible)) {
                    if (entry.shown) sizeImage(entry);
                    return;
                }
                var url = entry.base + width + '.png';
                if (entry.visible) retain(entry, useTiles);
                clear(entry);
                entry.width = width;
                entry.tiled = useTiles;
                if (entry.visible && useTiles) {
                    syncTiles(entry, root.getBoundingClientRect());
                    entry.tiles.forEach(function (tile) {
                        var item = prepared.get(tile.url);
                        if (!item) return;
                        prepared.delete(tile.url);
                        show(tile, entry, item.decoded);
                    });
                } else if (prepared.has(url)) {
                    show(entry, entry, prepared.get(url).decoded);
                    prepared.delete(url);
                }
                updateState(entry);
            });
            discardZoom();
            schedule();
        }

        // After a pause, prepare one exact keyboard step in each direction.
        // Share the 24 MP budget with recently displayed images. A page jump
        // speculates only the larger step in a spare request slot.
        prepareZoom = function (zoom, landing) {
            deferredZoom = 0;
            if (document.hidden || holdUntil > Date.now() || hints.size) return;
            if (pendingScale) { deferredZoom = zoom; return; }
            // The idle timer can beat the last neighbor's decode. Let the
            // normal queue start this one request once it really is idle.
            if (active.size && (!landing || active.size >= MAX_REQUESTS)) { deferredZoom = zoom; return; }
            // Enable the inner content-visibility boundary at idle. Doing
            // this while inserting all the text slows the first open.
            if (!root.classList.contains('pdf2html-zoom-prepared')) root.classList.add('pdf2html-zoom-prepared');
            var ratio = pixelRatio();
            var budget = MAX_SAVED_PIXELS - recentPixels;
            if (!Array.isArray(zoom)) budget = Math.min(budget, 8000000);
            zoomCache.forEach(function (item) { if (!item.entry.visible) discardZoom(item.entry); });
            zoomCache.forEach(function (item) { budget -= item.pixels; });
            var sizes = Array.isArray(zoom) ? zoom : [zoom];
            sizes.forEach(function (size) {
                visible.forEach(function (entry) {
                    if ((!entry.shown && !(landing && entry.job)) || active.size >= MAX_REQUESTS ||
                            zoomCache.size >= 4) return;
                    var width = Math.ceil(entry.cssWidth * (size * ratio));
                    var url = entry.base + width + '.png';
                    if (recent.has(url) || zoomCache.has(url)) return;
                    var height = Math.ceil(entry.pageHeight * (width / entry.pageWidth));
                    if (width === entry.width || tiled(entry, width) || width * height > budget) return;
                    budget -= width * height;
                    var candidate = { entry: entry, preview: true, width: width, pixels: width * height };
                    zoomCache.set(url, candidate);
                    start(candidate, entry, url, width, height);
                });
            });
        };
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) { schedule(); return; }
            visible.forEach(function (entry) {
                if (entry.cover) {
                    cancel(entry.cover);
                    entry.cover = null;
                }
            });
            recent.forEach(drop);
            recent.clear();
            recentPixels = 0;
            deferredZoom = 0;
            if (hints.size) readerHint(null);
            discardZoom();
        });

        function dimensions(pf, img) {
            var cssWidth = parseFloat(pf.style.width);
            var size = img.getAttribute('data-reader-page-size') || '';
            var pageWidth = parseFloat(size) || cssWidth;
            var pageHeight = parseFloat(size.slice(size.indexOf(' ') + 1)) || parseFloat(pf.style.height);
            if (!(pageWidth > 0 && pageHeight > 0 && cssWidth > 0)) return;
            return {
                cssWidth: cssWidth, pageWidth: pageWidth, pageHeight: pageHeight,
                maxWidth: Number(img.getAttribute('data-reader-max-width')) || 6000,
            };
        }
        pages().forEach(function (pf) {
            var img = pf.firstElementChild?.firstElementChild;
            if (!img || !img.matches('img.bi[data-reader-raster]')) img = pf.querySelector('img.bi[data-reader-raster]');
            if (!img) return;
            var size = dimensions(pf, img);
            if (!size) return;
            var entry = {
                page: pf, img: img, base: img.getAttribute('data-reader-raster'), ...size,
                near: false, kept: false, visible: false, tiles: new Map(),
            };
            entry.width = wantedWidth(entry);
            entry.tiled = tiled(entry, entry.width);
            img.setAttribute('src', PLACEHOLDER);
            entries.set(pf, entry);
            order.push(entry);
            pf.dataset.pdf2htmlRasterState = entry.state = 'unloaded';
        });
        if (!entries.size) return;

        var observers = [], nearby = groups && new Set();
        function observe(margin, apply) {
            var observer = new window.IntersectionObserver(function (changes) {
                changes.forEach(function (change) {
                    if (nearby && !nearby.has(change.target.parentElement)) return;
                    var entry = entries.get(change.target);
                    // Each observer initially reports every page. Distant
                    // pages with no work or images have nothing to release.
                    if (entry && (change.isIntersecting || entry.near || entry.kept || entry.visible
                            || entry.shown || entry.job || entry.failed || entry.tiles.size)) {
                        apply(entry, change.isIntersecting);
                    }
                });
                schedule();
            }, { root: root, rootMargin: margin, threshold: 0 });
            if (groups) observers.push({ observer: observer, apply: apply });
            else entries.forEach(function (entry) { observer.observe(entry.page); });
        }
        observe('0px', setVisible);
        // An image that failed is asked for again when its page comes near,
        // also one asked for ahead of a jump.
        function comeNear(entry) {
            if (!entry.near) entry.failed = false;
            entry.near = true;
        }
        observe(NEAR_MARGIN, function (entry, on) {
            if (on) comeNear(entry);
            else entry.near = false;
            if (!on && !hints.has(entry)) { cancel(entry); entry.failed = false; }
            updateState(entry);
        });
        observe(KEEP_MARGIN, function (entry, on) {
            entry.kept = on;
            if (!on) discardZoom(entry);
            if (!on && !hints.has(entry)) { clear(entry); clearTiles(entry); updateState(entry); }
        });

        if (groups) {
            // Watch group boundaries beyond the largest keep margin.
            // A long book then needs per-page observers only near the
            // viewport. A programmatic jump still starts work immediately.
            var monitor = new window.IntersectionObserver(function (changes) {
                changes.forEach(function (change) {
                    var group = change.target;
                    if (change.isIntersecting === nearby.has(group)) return;
                    if (change.isIntersecting) nearby.add(group);
                    else nearby.delete(group);
                    for (var pf of group.children) {
                        var entry = entries.get(pf);
                        if (!entry) continue;
                        observers.forEach(function (watch) {
                            if (change.isIntersecting) watch.observer.observe(pf);
                            else {
                                watch.observer.unobserve(pf);
                                watch.apply(entry, false);
                            }
                        });
                    }
                });
                schedule();
            }, { root: root, rootMargin: '400% 0px', threshold: 0 });
            groups.forEach(function (group) { monitor.observe(group); });
        }

        // Ask for the pages on screen before the first observer callback.
        (function kick() {
            visiblePages().slice(0, 4).forEach(function (pf) {
                var entry = entries.get(pf);
                if (!entry) return;
                entry.near = entry.kept = true;
                setVisible(entry, true);
            });
            pump();
        })();

        // Numeric commands and quick open have one provisional destination.
        // Decode just its prospective viewport in the ordinary bounded queue.
        // Never change the scroll position or the observer's idea of visibility.
        readerHint = function (pf, y, lead) {
            if (pf) deferredZoom = 0;
            var next = new Set();
            var target = entries.get(pf);
            if (target && !target.tiled && !document.hidden) {
                var rect = pf.getBoundingClientRect();
                var top = (lead || 0) - (y || 0) * rect.height / target.pageHeight;
                next.add(target);
                var index = order.indexOf(target);
                if (top > 12 && index > 0) next.add(order[index - 1]);
                if (top + rect.height < root.clientHeight && index + 1 < order.length) next.add(order[index + 1]);
            }
            if (!hints.size && !next.size) return;
            hints.forEach(function (entry) {
                if (next.has(entry) || entry.near) return;
                if (entry.kept) cancel(entry);
                else clear(entry);
                updateState(entry);
            });
            hints = next;
            if (hintTimer) window.clearTimeout(hintTimer);
            hintTimer = hints.size ? window.setTimeout(function () { readerHint(null); }, 1500) : null;
            schedule();
        };
        readerJumped = function (kind) {
            // A search or outline jump can expose two pages at once. Let
            // both finish and accept input before decoding unseen neighbors.
            // A new jump or a page scrolling into view always takes priority.
            delayNeighbors(kind === 'point' ? 100 : 0);
            var landing = visiblePages();
            visible.forEach(function (entry) {
                if (landing.indexOf(entry.page) < 0) {
                    entry.retain = entry.shown;
                    setVisible(entry, false);
                }
            });
            // The previous viewport's observer callbacks are a frame behind
            // a synchronous jump. Do not let those old neighbors compete
            // with the destination or revive a no-longer-visible request.
            var box = root.getBoundingClientRect();
            var leaving = [];
            order.forEach(function (entry) {
                if (!(entry.near || entry.kept || entry.job || entry.tiles.size) || landing.includes(entry.page)) return;
                var rect = entry.page.getBoundingClientRect();
                if (rect.bottom >= box.top - box.height && rect.top <= box.bottom + 2 * box.height) return;
                leaving.push({ entry: entry, far: rect.bottom < box.top - 3 * box.height || rect.top > box.bottom + 3 * box.height });
            });
            // Read all old rectangles before removing images. Interleaving
            // those two operations forced a layout for each departing page.
            leaving.forEach(function (item) {
                var entry = item.entry;
                entry.near = false;
                cancel(entry);
                discardZoom(entry);
                if (item.far) {
                    entry.kept = false;
                    clear(entry);
                    clearTiles(entry);
                }
                updateState(entry);
            });
            landing.forEach(function (pf) {
                var entry = entries.get(pf);
                if (!entry) return;
                comeNear(entry);
                entry.kept = true;
                setVisible(entry, true);
                updateState(entry);
            });
            if (hints.size) readerHint(null);
            pump();
            if (kind !== 'page') return;
            // Do not wait a frame for the near observer before preparing
            // the next page. This is the same single forward neighbor it
            // would request and still uses one of the three shared slots.
            var last = entries.get(landing[landing.length - 1]);
            var next = last && order[order.indexOf(last) + 1];
            if (next && !document.hidden && !next.job && !next.shown && !next.failed &&
                !next.tiled && active.size < MAX_REQUESTS &&
                next.page.getBoundingClientRect().top < box.bottom + 2 * box.height) {
                next.near = next.kept = true;
                updateState(next);
                pump();
            }
            document.dispatchEvent(new CustomEvent('pdf2html-jumped'));
        };
        // A scroll can move within the same oversized page without changing
        // its intersection. Recompute its visible tiles in that case.
        root.addEventListener('scroll', function () {
            var tiled = false;
            visible.forEach(function (entry) {
                if (entry.tiled) tiled = true;
            });
            if (tiled) schedule();
        }, { passive: true });
        // Device changes and browser magnification outside our cancelable
        // wheel path still require new pixels at the resulting density.
        function settleDensity() {
            densityTimer = null;
            if (pendingScale?.measure || (currentScale() === scale && pixelRatio() === density)) {
                schedule();
                return;
            }
            holdUntil = 0;
            setPendingScale({ images: new Map() });
            planScale(pendingScale);
        }
        function resize() {
            if (pendingScale?.measure) return;
            if (densityTimer) window.clearTimeout(densityTimer);
            densityTimer = null;
            if (pendingScale) { releaseBatch(pendingScale.images); setPendingScale(null); }
            if (currentScale() !== scale || pixelRatio() !== density) {
                densityTimer = window.setTimeout(settleDensity, 32);
            } else schedule();
        }
        document.addEventListener('pdf2html-viewport-change', resize);
        // A held zoom key coalesces until it stops repeating. A release is
        // an explicit end to that gesture, even inside the debounce window.
        finishZoom = function () {
            if (!holdUntil) return;
            holdUntil = 0;
            if (holdTimer) { window.clearTimeout(holdTimer); holdTimer = null; }
            schedule();
        };
        document.addEventListener('pdf2html-page-shift-change', function () { alignPages(); schedule(); });
        window.addEventListener('resize', alignPages);
        window.addEventListener('resize', resize);
        if (viewport) {
            viewport.addEventListener('resize', resize);
            viewport.addEventListener('scroll', schedule, { passive: true });
        }
        if (window.matchMedia) {
            // Moving to another display can change the device ratio without
            // resizing either viewport. Some Chromium configurations also
            // omit the resolution event. Check only the scalar while visible,
            // never measure page rectangles unless the ratio actually changed.
            var ratioTimer, observedRatio;
            function checkRatio() {
                if (observedRatio === window.devicePixelRatio) return;
                observedRatio = window.devicePixelRatio;
                if (!pendingScale && !densityTimer && pixelRatio() !== density) resize();
            }
            function watchDisplay() {
                window.clearInterval(ratioTimer);
                if (document.hidden) return;
                checkRatio();
                ratioTimer = window.setInterval(checkRatio, 500);
            }
            function watchPixelRatio() {
                var media = window.matchMedia('(resolution: ' + window.devicePixelRatio + 'dppx)');
                media.addEventListener('change', function () {
                    resize();
                    watchPixelRatio();
                }, { once: true });
            }
            document.addEventListener('visibilitychange', watchDisplay);
            watchDisplay();
            watchPixelRatio();
        }

        // During a streaming open, only empty frames can have estimated
        // dimensions. Resolve them before releasing any queued image reads.
        // Keep the same point on the page under the reader's eyes.
        return function resolvePageSizes(shell) {
            var anchor;
            for (var entry of order) {
                var frame = shell.getElementById(entry.page.id);
                var img = frame?.querySelector('img[data-reader-raster]');
                if (!img || img.dataset.readerPageSize === entry.img.dataset.readerPageSize) continue;
                var size = dimensions(frame, img);
                if (!size) continue;
                if (!anchor) anchor = viewAnchor();
                clear(entry);
                clearTiles(entry);
                discardZoom(entry);
                entry.page.style.width = frame.style.width;
                entry.page.style.height = frame.style.height;
                Object.assign(entry.img.dataset, img.dataset);
                Object.assign(entry, size, { base: img.dataset.readerRaster });
                entry.width = wantedWidth(entry);
                entry.tiled = tiled(entry, entry.width);
                updateState(entry);
            }
            if (anchor) {
                restoreViewAnchor(anchor);
                document.dispatchEvent(new CustomEvent('pdf2html-rescaled', { detail: { refit: true } }));
                schedule();
            }
            var pending = document.querySelector('#outline[aria-busy="true"]');
            if (pending) {
                var complete = shell.getElementById('outline');
                pending.replaceChildren(...complete.childNodes);
                pending.removeAttribute('aria-busy');
                outlineCache = null;
                document.dispatchEvent(new CustomEvent('pdf2html-outline-ready'));
            }
        };
    }
    var readerJumped = null, readerHint = null, prepareZoom = null, changeZoom = null, finishZoom = null;

    return {
        container: container,
        pages: pages,
        totalPages: totalPages,
        page: page,
        pageNumber: pageNumber,
        pageFromNode: pageFromNode,
        pageNumberFromNode: pageNumberFromNode,
        pageNumberFromHash: pageNumberFromHash,
        outline: outline,
        pageContent: pageContent,
        pageText: pageText,
        pageTextBoundaryPosition: pageTextBoundaryPosition,
        visiblePages: visiblePages,
        pageExtent: pageExtent,
        scrollTo: function (top, left) { jumpTo(container(), top, left); },
        scrollBy: scrollBy, scrollAcrossTo: scrollAcrossTo,
        scrollOn: scrollOn,
        scrollToPage: scrollToPage,
        scrollToPagePoint: scrollToPagePoint,
        hintPage: function (pf, y, lead) { if (readerHint) readerHint(pf, y, lead); },
        prepareZoom: function (zoom, landing) { if (prepareZoom) prepareZoom(zoom, landing); },
        finishZoom: function () { if (finishZoom) finishZoom(); },
        changeZoom: function (measure, complete, interactive) {
            if (changeZoom) changeZoom(measure, complete, interactive);
            else { measure(); complete(true); }
        },
        mostVisiblePage: mostVisiblePage,
        viewAnchor: viewAnchor,
        restoreViewAnchor: restoreViewAnchor,
        isTextPending: isTextPending,
        mountRasterLifecycle: mountRasterLifecycle,
    };
}
