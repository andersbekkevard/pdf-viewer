// Text: page-wise selection reshaping, text extraction (`:yank`) and the
// clipboard.
export function createTextInteraction(core) {
    var document = core.document;
    var window = core.window;
    var navigator = core.navigator;
    var navigation = core.navigation;
    var documentModel = core.documentModel;
    var scrollOff = core.scrollOff;
    var notify = core.notify || function () {};
    var sourceRef = core.sourceRef || function () { return ''; };
    var location = core.location;
    var readerText = core.readerText;

    // ---------------------------------------------------------------- selection
    function selectionPageSpan(sel) {
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
        var anchorPage = documentModel.pageNumberFromNode(sel.anchorNode);
        var focusPage = documentModel.pageNumberFromNode(sel.focusNode);
        if (!anchorPage || !focusPage) return null;
        return {
            start: Math.min(anchorPage, focusPage),
            end: Math.max(anchorPage, focusPage),
            anchor: anchorPage,
            focus: focusPage,
        };
    }

    // The pages a selection has text of. After `e` it ends at the top of a page
    // and after `q` it starts at the end of one, with nothing of either in it.
    function quotedPages(sel, span) {
        var whole = sel.getRangeAt(0), quoted = [];
        for (var n = span.start; n <= span.end; n++) {
            var part = document.createRange();
            part.selectNodeContents(documentModel.page(n));
            if (n === span.start) part.setStart(whole.startContainer, whole.startOffset);
            if (n === span.end) part.setEnd(whole.endContainer, whole.endOffset);
            if (part.toString().trim()) quoted.push(n);
        }
        return { start: quoted[0], end: quoted[quoted.length - 1] };
    }

    // e/q/E with an active selection: move its focus end by pages, anchor
    // fixed. Forward lands at the start of the target page, backward at its
    // end. False when there is no selection to extend.
    function extendSelectionByPage(delta) {
        var sel = window.getSelection();
        var span = selectionPageSpan(sel);
        if (!span || typeof sel.extend !== 'function') return false;
        var total = documentModel.totalPages();
        if (!total) return false;
        var targetPage = Math.max(1, Math.min(total, span.focus + delta));
        if (targetPage === span.focus) return true;
        var pos = documentModel.pageTextBoundaryPosition(targetPage, delta > 0);
        if (!pos) return false;
        document.body.classList.remove('pdf2html-search-entered');
        try {
            sel.extend(pos.node, pos.offset);
            // The view follows the end of the selection by its text
            // (overlay-scrolloff.js). A page without text is shown from its top.
            if (pos.node.nodeType === 1) documentModel.scrollToPage(pos.node, 8);
            return true;
        } catch (e) {
            return false;
        }
    }

    // `c` with an active selection: select the whole outline chapter that
    // contains the selection's focus.
    function selectCurrentChapterFromSelection() {
        var sel = window.getSelection();
        var span = selectionPageSpan(sel);
        if (!span) return false;
        var chapter = navigation.chapterRange(span.focus);
        if (!chapter) return false;
        var startPos = documentModel.pageTextBoundaryPosition(chapter.start, true);
        var endPos = documentModel.pageTextBoundaryPosition(chapter.end - 1, false);
        if (!startPos || !endPos) return false;
        document.body.classList.remove('pdf2html-search-entered');
        try {
            // A selection reshape: let the browser's own selection scroll
            // carry the viewport, and keep caret follow from adding a second,
            // competing scroll.
            scrollOff.suppressFollow(500);
            var range = document.createRange();
            range.setStart(startPos.node, startPos.offset);
            range.setEnd(endPos.node, endPos.offset);
            sel.removeAllRanges();
            sel.addRange(range);
            return true;
        } catch (e) {
            return false;
        }
    }

    // --------------------------------------------------------------- extraction
    // Each visual line is a `.t`; documentModel.pageText joins them
    // with '\n' to keep the line structure that textContent would collapse.
    // Offscreen pages keep their DOM (content-visibility), so this reads the
    // whole document. A reader document may still be loading text: wait for
    // the pages first, and name any whose text could not be loaded rather
    // than copy a partial document silently.
    function pageRangeText(startPage, endPageExcl) {
        return readerText.whenLoaded(startPage, endPageExcl).then(function (loaded) {
            var missing = loaded.missing || [];
            var out = [];
            for (var p = startPage; p < endPageExcl; p++) {
                var t = missing.indexOf(p) >= 0 ? '[text of page ' + p + ' could not be loaded]'
                    : documentModel.pageText(p);
                if (t) out.push(t);
            }
            return out.join('\n\n');
        });
    }

    // Copy, then say what was copied (or that nothing was).
    function copy(value, what, from, to) {
        var pendingOcr = 0;
        for (var n = from || 0; n < (to || 0); n++) {
            var pf = documentModel.page(n);
            if (pf && pf.getAttribute("data-reader-ocr") === "pending") pendingOcr++;
        }
        var suffix = pendingOcr ? "; " + plural(pendingOcr, "scanned page") + " still being read" : "";
        if (!value) { notify('Nothing to copy' + suffix, { error: true }); return; }
        writeClip(value).then(function (ok) {
            if (ok) notify('Copied ' + what + suffix);
            else notify('Could not copy to the clipboard', { error: true });
        });
    }
    function plural(n, word) { return n.toLocaleString() + ' ' + word + (n === 1 ? '' : 's'); }

    // "Title, Chapter, p. 12" for a page, and the same with where the
    // document came from, as the last line of a quote.
    function reference(page) {
        var entry = navigation.chapterAt(page);
        var parts = [(document.title || 'Document').trim()];
        if (entry && entry.label) parts.push(entry.label);
        parts.push('p. ' + page);
        return parts.join(', ');
    }
    function yankRef() {
        var page = navigation.page();
        var chapter = navigation.chapterLabel(page);
        copy((chapter ? chapter + ' · ' : '') + 'p. ' + page, 'reference');
    }
    function yankPage() {
        var page = navigation.page();
        pageRangeText(page, page + 1).then(function (body) { copy(body, 'page ' + page, page, page + 1); });
    }
    function yankChapter() {
        var r = navigation.chapterRange(navigation.chapterPage());
        if (!r) { notify('This document has no chapters', { error: true }); return; }
        pageRangeText(r.start, r.end).then(function (body) {
            copy(body ? (r.label ? r.label + '\n\n' : '') + body : '', 'chapter (' + plural(r.end - r.start, 'page') + ')', r.start, r.end);
        });
    }
    function yankDocument() {
        var total = documentModel.totalPages();
        pageRangeText(1, total + 1).then(function (body) {
            copy(body ? (document.title || 'Document').trim() + '\n\n' + body : '', 'document (' + plural(total, 'page') + ')', 1, total + 1);
        });
    }
    // The selection as a quote that says where it is from, for pasting into
    // notes or a model's context:
    //
    //   > the selected text, lines rejoined
    //
    //   Title, Chapter, p. 12
    //   <source path or URL, if different from the link below>
    //   <link that reopens the document at that page>
    function yankQuote() {
        var sel = window.getSelection();
        var span = selectionPageSpan(sel);
        var raw = sel ? sel.toString() : '';
        if (!span || !raw.trim()) { notify('Select some text first', { error: true }); return; }
        span = quotedPages(sel, span);
        // A line break inside a paragraph is layout; a word hyphenated across
        // it is one word.
        var quote = raw.replace(/\r/g, '').replace(/([A-Za-z\u00C0-\u024F])-\n(?=[a-z\u00DF-\u024F])/g, '$1')
            .replace(/\n{2,}/g, '\u0000').replace(/\s*\n\s*/g, ' ').replace(/\u0000/g, '\n\n').trim();
        var pages = span.start === span.end ? 'p. ' + span.start : 'pp. ' + span.start + '–' + span.end;
        var lines = ['> ' + quote.replace(/\n\n/g, '\n>\n> '), '', reference(span.start).replace(/p\. \d+$/, pages)];
        var source = sourceRef();
        // In place, the tab identifies the PDF even before the library
        // responds. On the daemon, omit internal routing parameters.
        var inPlace = core.daemon.embedded;
        var address = location && (inPlace ? location.href.split('#')[0] : location.origin + location.pathname);
        if (source && (!inPlace || source.startsWith('/'))) lines.push(source);
        if (address) lines.push(address + '#page=' + span.start);
        copy(lines.join('\n'), 'quote with reference (' + pages + ')');
    }
    function dispatchYank(kind) {
        var k = (kind || '').toLowerCase().trim();
        if (k === 'page') yankPage();
        else if (k === 'chapter' || k === 'ch') yankChapter();
        else if (k === 'document' || k === 'doc') yankDocument();
        else if (k === 'quote' || k === 'q' || k === 'selection') yankQuote();
        else yankRef();
    }

    // ---------------------------------------------------------------- clipboard
    // The browser's own copy adds the markup of the text layer: see-through
    // text in a fallback font at fixed places. An editor that keeps
    // formatting pastes that as invisible or misplaced text, so only the
    // words are copied.
    function onCopy(event) {
        var sel = window.getSelection();
        var root = documentModel.container();
        if (event.defaultPrevented || !event.clipboardData || !root || !sel || sel.isCollapsed) return;
        if (!sel.containsNode(root, true)) return;   // a field or the sidebar
        event.clipboardData.setData('text/plain', sel.toString());
        event.preventDefault();
    }
    document.addEventListener('copy', onCopy);

    function writeClip(text) {
        if (!text) return Promise.resolve(false);
        var value = String(text);
        if (navigator.clipboard && navigator.clipboard.writeText) {
            try {
                return navigator.clipboard.writeText(value).then(function () {
                    return true;
                }, function () {
                    return fallbackWriteClip(value);
                });
            } catch (e) {
                return Promise.resolve(fallbackWriteClip(value));
            }
        }
        return Promise.resolve(fallbackWriteClip(value));
    }

    // execCommand('copy') through a temporary textarea, restoring the
    // reader's selection and focus afterwards.
    function fallbackWriteClip(text) {
        var ta = document.createElement('textarea');
        var active = document.activeElement;
        var selection = window.getSelection ? window.getSelection() : null;
        var ranges = [];
        try {
            if (selection) {
                for (var i = 0; i < selection.rangeCount; i++) {
                    ranges.push(selection.getRangeAt(i).cloneRange());
                }
            }
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.left = '-9999px';
            ta.style.top = '0';
            document.body.appendChild(ta);
            ta.select();
            ta.setSelectionRange(0, ta.value.length);
            return !!document.execCommand && document.execCommand('copy');
        } catch (e) {
            return false;
        } finally {
            if (ta.parentElement) ta.remove();
            if (selection) {
                selection.removeAllRanges();
                ranges.forEach(function (r) { selection.addRange(r); });
            }
            if (active && active.focus) active.focus({ preventScroll: true });
        }
    }

    return {
        extendSelectionByPage: extendSelectionByPage,
        selectCurrentChapterFromSelection: selectCurrentChapterFromSelection,
        dispatchYank: dispatchYank,
        writeClip: writeClip,
    };
}
