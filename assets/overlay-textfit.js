// Text fit for reader shells (daemon/reader.py).
//
// A reader page paints its text in the raster; the `.t` lines above it are
// transparent and exist for selection, find, copy and Vimium. The browser
// lays them out in a fallback font, whose glyphs are not as wide as the
// document's. Each segment carries the width it occupies on the page
// (`data-w`, page px), and this module sets a letter-spacing that makes the
// fallback text exactly that wide, so a highlight covers the inked glyphs.
//
// Letter-spacing rather than a transform: segments are inline, so a line
// stays one find run. Widths come from a canvas, so fitting never forces
// layout. Fit the lines that can actually be seen. The text of every other
// page remains in the document for whole-document find, selection and copy.
export function createTextFit(core) {
    var document = core.document;
    var window = core.window;
    var documentModel = core.documentModel;

    // Characters that make one letter with their neighbour, or take two units
    // of the string. Spacing is added once per letter.
    var JOINED = /\p{M}|[\u0e33\u0eb3\u1100-\u11ff\u200d\u{10000}-\u{10ffff}]/u;

    var context = null;
    var fitted = new WeakSet();

    function fitPage(pf) {
        if (fitted.has(pf) || documentModel.isTextPending(pf)) return;
        fitted.add(pf);
        var nodes = pf.querySelectorAll('[data-w]');
        var font = null;
        for (var i = 0; i < nodes.length; i++) {
            var node = nodes[i];
            var text = node.textContent;
            var width = parseFloat(node.getAttribute('data-w'));
            if (!text || !(width > 0)) continue;
            var line = node.classList.contains('t') ? node : node.closest('.t');
            var size = line ? parseFloat(line.style.fontSize) : 0;
            if (!(size > 0)) continue;
            // The line's fallback family and style, as its classes set them
            // in the page (fs serif, fm monospace, fb bold, fi italic).
            var cls = line.classList;
            var wanted = (cls.contains('fi') ? 'italic ' : '') + (cls.contains('fb') ? 'bold ' : '') + size + 'px '
                + (cls.contains('fm') ? 'monospace' : cls.contains('fs') ? 'serif' : 'sans-serif');
            if (wanted !== font) { font = wanted; context.font = font; }
            // Measured with 1px of spacing, as laid out: non-zero spacing
            // turns ligatures off in both the canvas and the page.
            var spaced = context.measureText(text).width, count = text.length;
            if (JOINED.test(text)) {
                context.letterSpacing = '2px';
                count = Math.round(context.measureText(text).width - spaced);
                context.letterSpacing = '1px';
                if (!count) continue;
            }
            var natural = spaced - count;
            node.style.letterSpacing = ((width - natural) / count).toFixed(3) + 'px';
        }
    }

    function mount() {
        context = document.createElement('canvas').getContext('2d');
        if (!context) return;
        context.fontKerning = 'none';
        context.letterSpacing = '1px';

        function fitVisible() { documentModel.visiblePages().forEach(fitPage); }
        fitVisible();
        // A native find or scrollbar drag can move without an overlay jump.
        // Scroll events run before paint even when no page number changes.
        documentModel.container().addEventListener('scroll', fitVisible, { passive: true });
        document.addEventListener('pdf2html-page-change', fitVisible);
        // At the top of a document a zoom or a taller window shows more pages
        // without a scroll.
        document.addEventListener('pdf2html-rescaled', fitVisible);
        window.addEventListener('resize', fitVisible);
        document.addEventListener('pdf2html-text-ready', function (event) {
            (event.detail.visible || documentModel.visiblePages()).forEach(fitPage);
        });
    }

    // Lines added to a page after load (overlay-ocr.js): fit the page again.
    // Segments already fitted get the same spacing.
    function refit(pf) {
        if (!context) return;
        fitted.delete(pf);
        fitPage(pf);
    }

    return { mount: mount, refit: refit };
}
