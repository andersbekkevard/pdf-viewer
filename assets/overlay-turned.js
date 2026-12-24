// A drag that starts on slanted text (class `turned`, daemon/reader.py): an
// axis label, or a table printed sideways.
//
// Chromium follows such a drag while the pointer is on the text. Beside it,
// it looks for the nearest line as if every line were level, and the
// selection jumps across the page. There, measure to the lines where they
// are and move the end of the selection to the nearest one.
export function createTurnedDrag(core) {
    var document = core.document;
    var window = core.window;
    var documentModel = core.documentModel;

    var press = null;   // {page, transform, x, y} while the button is down
    var frame = 0;

    function turnedLine(node) {
        var el = node && node.nodeType === 1 ? node : node && node.parentElement;
        return el && el.closest ? el.closest('.turned') : null;
    }

    // The pointer in a line's own frame: `along` its baseline and `across`
    // it, from its top-left corner, in page px.
    function local(line, frame, x, y) {
        var dx = (x - frame.x) / frame.zoom - parseFloat(line.style.left);
        var dy = (y - frame.y) / frame.zoom - parseFloat(line.style.top);
        return { along: dx * frame.cos + dy * frame.sin, across: dy * frame.cos - dx * frame.sin };
    }

    function nearest(frame, x, y) {
        var best = null, least = Infinity;
        var lines = press.page.querySelectorAll('.turned');
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            if (line.style.transform !== press.transform) continue;
            var p = local(line, frame, x, y);
            var out = Math.max(0, -p.along, p.along - line.offsetWidth);
            var off = Math.max(0, -p.across, p.across - parseFloat(line.style.fontSize));
            var distance = Math.hypot(out, off);
            if (distance < least) { least = distance; best = line; }
        }
        return best;
    }

    // The gap between two characters nearest to the pointer along the line.
    function caretIn(line, frame, x, y) {
        var target = local(line, frame, x, y).along;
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
                if (local(line, frame, r.x + r.width / 2, r.y + r.height / 2).along < target) lo = mid + 1;
                else hi = mid;
            }
            last = { node: node, offset: lo };
            if (lo < node.length) break;
        }
        return last;
    }

    function follow() {
        frame = 0;
        if (!press || !press.moved) return;
        var selection = window.getSelection();
        if (!selection || !selection.anchorNode || !turnedLine(selection.anchorNode)) return;
        if (turnedLine(document.elementFromPoint(press.x, press.y))) return;
        var box = press.page.getBoundingClientRect();
        var angle = parseFloat((/rotate\((-?[\d.]+)deg\)/.exec(press.transform) || [])[1]) * Math.PI / 180;
        if (isNaN(angle) || !press.page.offsetWidth) return;
        var place = { x: box.x, y: box.y, zoom: box.width / press.page.offsetWidth, cos: Math.cos(angle), sin: Math.sin(angle) };
        var line = nearest(place, press.x, press.y);
        var caret = line && caretIn(line, place, press.x, press.y);
        if (caret) selection.extend(caret.node, caret.offset);
    }

    function onMouseDown(event) {
        press = null;
        var line = event.button === 0 && event.detail === 1 && turnedLine(event.target);
        var page = line && documentModel.pageFromNode(line);
        if (page) press = { page: page, transform: line.style.transform, x: event.clientX, y: event.clientY, moved: false };
    }
    function onMouseMove(event) {
        if (!press) return;
        if (!(event.buttons & 1)) { press = null; return; }
        press.x = event.clientX;
        press.y = event.clientY;
        press.moved = true;
        // After Chromium's own step for this movement, before it is painted.
        if (!frame) frame = window.requestAnimationFrame(follow);
    }
    function onMouseUp() {
        if (frame) { window.cancelAnimationFrame(frame); follow(); }
        press = null;
    }

    function mount() {
        document.addEventListener('mousedown', onMouseDown, true);
        window.addEventListener('mousemove', onMouseMove, true);
        window.addEventListener('mouseup', onMouseUp, true);
        window.addEventListener('blur', function () { press = null; });
    }

    return { mount: mount };
}
