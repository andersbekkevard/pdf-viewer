// The counter follows navigation. By default it appears on a page turn
// and fades after the last turn. ⌘⇧. or :counter keeps it on screen.
import { followViewport } from './overlay-dom.js';

export function createPageCounter(core) {
    var document = core.document;
    var prefs = core.prefs;
    var navigation = core.navigation;
    var documentModel = core.documentModel;
    var isInputTarget = core.isInputTarget;

    var pill, cur, leftEl, rightEl, leftText, rightText;
    // The first page-change event is the load itself, not a move.
    var lastPage = null;
    var flashTimer = null;

    function hideBrief() {
        if (flashTimer !== null) clearTimeout(flashTimer);
        flashTimer = null;
        document.body.classList.remove('pageno-flash');
    }
    function applyVisibility() {
        var visible = prefs.get('pageCounterVisible');
        document.body.classList.toggle('pageno-hidden', !visible);
        if (visible || !prefs.get('pageCounterBrief')) hideBrief();
        if (visible) renderChapter(navigation.chapter());
        else {
            pill.removeAttribute('title');
            leftEl.hidden = rightEl.hidden = true;
            recenter();
        }
    }
    function pageChanged(e) {
        var page = e.detail && e.detail.page;
        if (!page || page === lastPage) return;
        var initial = lastPage === null;
        lastPage = page;
        cur.textContent = String(page);
        pill.setAttribute('aria-label', 'Open pages, page ' + page + ' of ' + documentModel.totalPages());
        if (initial) return;
        if (prefs.get('pageCounterVisible') || !prefs.get('pageCounterBrief')) return;
        // Extend one continuous appearance even if a turn interrupts the fade.
        document.body.classList.add('pageno-flash');
        if (flashTimer !== null) clearTimeout(flashTimer);
        flashTimer = setTimeout(hideBrief, 1100);
    }

    // Split the active outline label into "Ch. N" + title when it follows the
    // common "1.2 Title" pattern. The chapter reference goes left and the
    // title right; with only one part, it goes left so the pill stays compact.
    function renderChapter(entry) {
        var deep = entry;
        if (entry) {
            var list = navigation.entries();
            var rootLi = entry.link.closest('li');
            while (rootLi && rootLi.parentElement && rootLi.parentElement.closest('li')) rootLi = rootLi.parentElement.closest('li');
            entry = list.find(function (e) { return e.link.closest('li') === rootLi; }) || entry;
        }
        pill.title = deep && deep !== entry ? entry.label + ' · ' + deep.label : (entry ? entry.label : '');
        var label = entry ? entry.label : '';
        var chap = '', sub = '';
        var m = label.match(/^\s*((?:\d+)(?:\.\d+)*)\s+(.*)$/);
        if (m) { chap = 'Ch. ' + m[1]; sub = m[2]; } else sub = label;
        var lt = '', rt = '', leftKind = 'sub', rightKind = 'sub';
        if (chap && sub) { lt = chap; rt = sub; leftKind = rightKind = 'muted'; }
        else if (chap) { lt = chap; leftKind = 'chap'; }
        else if (sub) lt = sub;
        leftText.className = 'text ' + leftKind;
        leftText.textContent = lt;
        rightText.className = 'text ' + rightKind;
        rightText.textContent = rt;
        leftEl.hidden = !lt;
        rightEl.hidden = !rt;
        recenter();
    }

    // With both sides visible, shift the pill by half the side-width
    // imbalance so the numerals sit on the viewport's exact middle. With zero
    // or one side, centre the pill as a whole: a single-sided pill pinned to
    // the middle looks lopsided.
    function recenter() {
        if (leftEl.hidden || rightEl.hidden) {
            pill.style.setProperty('--pageno-shift', '0px');
            return;
        }
        var gap = 8;
        var L = leftEl.offsetWidth + gap;
        var R = rightEl.offsetWidth + gap;
        pill.style.setProperty('--pageno-shift', ((R - L) / 2) + 'px');
    }

    function mount() {
        var total = documentModel.totalPages();
        if (!total) return;
        pill = document.createElement('button');
        pill.type = 'button';
        pill.setAttribute('aria-label', 'Open pages, page 1 of ' + total);
        pill.addEventListener('click', function () { document.querySelector('[data-tab="thumbs"]').click(); document.body.classList.add('sidebar-shown'); });
        pill.id = 'pdf2html-pageno';
        pill.innerHTML =
            '<span class="side left" hidden><span class="text"></span><span class="sep">·</span></span>' +
            '<span class="center">' +
                '<span class="cur" id="pdf2html-pageno-current">1</span>' +
                '<span class="sep">/</span><span class="tot">' + total + '</span>' +
            '</span>' +
            '<span class="side right" hidden><span class="sep">·</span><span class="text"></span></span>';
        document.body.appendChild(pill);
        cur = document.getElementById('pdf2html-pageno-current');
        leftEl = pill.querySelector('.side.left');
        rightEl = pill.querySelector('.side.right');
        leftText = leftEl.querySelector('.text');
        rightText = rightEl.querySelector('.text');
        // Content changes and viewport resizes can trip the max-width clamp.
        try { new ResizeObserver(recenter).observe(pill); } catch (_) {}

        followViewport(core.window.visualViewport, function (transform) {
            pill.style.setProperty('--pageno-viewport', transform);
        }, true);
        document.addEventListener('pdf2html-page-change', pageChanged);
        // A changing chapter title would move the numbers between turns.
        // The pinned counter keeps the full outline and hover details.
        document.addEventListener('pdf2html-chapter-change', function (e) {
            if (prefs.get('pageCounterVisible')) renderChapter(e.detail && e.detail.entry);
        });
        prefs.onChange('pageCounterVisible', applyVisibility);
        prefs.onChange('pageCounterBrief', applyVisibility);
        applyVisibility();

        document.addEventListener('keydown', function (e) {
            if (!(e.metaKey && e.shiftKey && e.code === 'Period')) return;
            if (isInputTarget(e.target)) return;
            e.preventDefault();
            prefs.toggle('pageCounterVisible');
        });
    }

    return { mount: mount };
}
