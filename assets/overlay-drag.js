// Where a drag ends when it is not on text.
//
// While the pointer is on a line, Chromium marks what the reader sees. Beside
// the text it takes the nearest line in a straight distance, and that is
// often not the one meant:
//   - to the right of a paragraph's short last line, the line above is
//     nearer, and the last line falls out of the selection;
//   - in the gap under a page, the next page is nearer, and a whole column of
//     it comes along;
//   - beside slanted text (class `turned`, daemon/reader.py: an axis label, a
//     table printed sideways) it measures as if every line were level.
// In those places the end of the selection is moved to the line meant.
export function createDragEnd(core) {
    var document = core.document;
    var window = core.window;
    var documentModel = core.documentModel;

    // Pointer travel (px) that makes a press a drag.
    var DRAG_THRESHOLD = 4;

    var press = null;   // {page, home, transform, from, start, x, y, moved} while the button is down
    var frame = 0;

    function closest(node, selector) {
        var el = node && node.nodeType === 1 ? node : node && node.parentElement;
        return el && el.closest ? el.closest(selector) : null;
    }

    // A page on the screen, seen along baselines at `angle` radians.
    function place(page, angle) {
        var box = page.getBoundingClientRect();
        return { x: box.x, y: box.y, zoom: box.width / page.offsetWidth || 1, cos: Math.cos(angle), sin: Math.sin(angle) };
    }
    // The angle of a line's baseline; a scan may lie a little askew.
    function angleOf(transform) {
        var angle = /rotate\((-?[\d.]+)deg\)/.exec(transform);
        return angle ? parseFloat(angle[1]) * Math.PI / 180 : 0;
    }
    // A screen point in a line's own frame: `along` its baseline and `across`
    // it, from its top-left corner, in page px.
    function local(line, at, x, y) {
        var dx = (x - at.x) / at.zoom - parseFloat(line.style.left);
        var dy = (y - at.y) / at.zoom - parseFloat(line.style.top);
        return { along: dx * at.cos + dy * at.sin, across: dy * at.cos - dx * at.sin };
    }
    // Every candidate line with the pointer's distance along and across it.
    function measure(page, x, y, transform) {
        var out = [];
        page.querySelectorAll(transform ? '.turned' : '.t:not(.turned)').forEach(function (line) {
            if (transform && line.style.transform !== transform) return;
            // Upright letters over one another (a sum sign with its limit)
            // are laid out sideways; the pointer must be on them.
            if (!transform && /rotate\(-?(90|180)deg\)/.test(line.style.transform)) return;
            var at = place(page, angleOf(line.style.transform));
            var p = local(line, at, x, y), width = line.offsetWidth, height = parseFloat(line.style.fontSize);
            out.push({
                line: line, at: at, width: width, height: height, left: parseFloat(line.style.left),
                beside: Math.max(0, -p.along, p.along - width), off: Math.max(0, -p.across, p.across - height),
            });
        });
        return out;
    }
    function nearest(lines) {
        var best = null, least = Infinity;
        lines.forEach(function (l) {
            var distance = Math.hypot(l.beside, l.off);
            if (distance < least) { least = distance; best = l; }
        });
        return best;
    }
    // The line on the pointer's own row, when it belongs to the column of the
    // nearest line above or below: it starts within that line and is no
    // further away than the next row would be.
    function shortLine(lines, near) {
        var best = null;
        lines.forEach(function (l) {
            if (l === near || !l.beside || l.off > near.off || l.off > l.height / 2) return;
            if (l.left < near.left - 2 * l.height || l.left > near.left + near.width) return;
            if (Math.abs(parseFloat(l.line.style.top) - parseFloat(near.line.style.top)) > 2.5 * l.height) return;
            if (!best || l.beside < best.beside) best = l;
        });
        return best;
    }

    // The gap between two characters nearest to the pointer along the line.
    function caretIn(measured, x, y) {
        var line = measured.line, at = measured.at;
        var target = local(line, at, x, y).along;
        var walker = document.createTreeWalker(line, window.NodeFilter.SHOW_TEXT);
        var range = document.createRange();
        var node, last = null;
        while ((node = walker.nextNode())) {
            if (!node.length) continue;
            var lo = 0, hi = node.length;
            while (lo < hi) {
                var mid = (lo + hi) >> 1;
                range.setStart(node, mid);
                range.setEnd(node, mid + 1);
                var r = range.getBoundingClientRect();
                if (local(line, at, r.x + r.width / 2, r.y + r.height / 2).along < target) lo = mid + 1;
                else hi = mid;
            }
            last = { node: node, offset: lo };
            if (lo < node.length) break;
        }
        return last;
    }

    // The page level with the pointer. Between two pages, the one the
    // selection comes from.
    function pageAt(target, y) {
        var page = documentModel.pageFromNode(target);
        if (page) return { page: page, y: y, gap: false };
        var level = null, above = null, below = null;
        documentModel.visiblePages().forEach(function (pf) {
            var box = pf.getBoundingClientRect();
            if (box.bottom <= y) above = { page: pf, y: box.bottom - 1, gap: true };
            else if (box.top > y) below = below || { page: pf, y: box.top + 1, gap: true };
            else level = { page: pf, y: y, gap: false };
        });
        if (level || !above || !below) return level;
        return documentModel.pageNumber(press.home) >= documentModel.pageNumber(below.page) ? below : above;
    }

    // The place in the text meant by a screen point, or null where
    // Chromium's own answer is right.
    function meant(x, y) {
        var target = document.elementFromPoint(x, y);
        if (!target || closest(target, press.transform ? '.turned' : '.t')) return null;
        var spot = pageAt(target, y), near;
        if (press.transform) {
            near = spot && nearest(measure(spot.page, x, spot.y, press.transform));
            if (near) return caretIn(near, x, spot.y);
            near = nearest(measure(press.page, x, y, press.transform));
            return near && caretIn(near, x, y);
        }
        if (!spot) return null;
        var lines = measure(spot.page, x, spot.y, '');
        near = nearest(lines);
        var own = near && shortLine(lines, near);
        if (!near || !(own || spot.gap)) return null;
        var end = own || near;
        return end.line.dir === 'rtl' ? null : caretIn(end, x, spot.y);
    }

    function follow() {
        frame = 0;
        if (!press || !press.moved) return;
        var selection = window.getSelection();
        if (!selection || !selection.anchorNode || !documentModel.pageFromNode(selection.anchorNode)) return;
        // The drag may also have started beside a short line. Chromium goes
        // on from its own start, so that is set again at every step.
        if (press.from) press.start = meant(press.from.x, press.from.y);
        press.from = null;
        var end = meant(press.x, press.y);
        if (press.start) {
            end = end || { node: selection.focusNode, offset: selection.focusOffset };
            selection.setBaseAndExtent(press.start.node, press.start.offset, end.node, end.offset);
        } else if (end) selection.extend(end.node, end.offset);
    }

    function onMouseDown(event) {
        press = null;
        if (event.button !== 0 || event.detail !== 1) return;
        var page = documentModel.pageFromNode(event.target);
        var turned = closest(event.target, '.turned');
        if (!page) return;
        press = {
            page: page, home: event.shiftKey && documentModel.pageFromNode(window.getSelection().anchorNode) || page,
            transform: turned ? turned.style.transform : '',
            // A Shift-click extends from where the selection started.
            from: event.shiftKey ? null : { x: event.clientX, y: event.clientY },
            x: event.clientX, y: event.clientY, moved: false,
        };
    }
    function onMouseMove(event) {
        if (!press) return;
        if (!(event.buttons & 1)) { press = null; return; }
        if (!press.moved && Math.abs(event.clientX - press.x) + Math.abs(event.clientY - press.y) < DRAG_THRESHOLD) return;
        press.x = event.clientX;
        press.y = event.clientY;
        press.moved = true;
        // After Chromium's own step for this movement, before it is painted.
        if (!frame) frame = window.requestAnimationFrame(follow);
    }
    function onMouseUp() {
        if (frame) window.cancelAnimationFrame(frame);
        follow();
        press = null;
    }

    function mount() {
        document.addEventListener('mousedown', onMouseDown, true);
        window.addEventListener('mousemove', onMouseMove, true);
        window.addEventListener('mouseup', onMouseUp, true);
        window.addEventListener('blur', function () { press = null; });
        // The browser's own drag of text that is already selected.
        document.addEventListener('dragstart', function () { press = null; }, true);
    }

    return { mount: mount };
}
