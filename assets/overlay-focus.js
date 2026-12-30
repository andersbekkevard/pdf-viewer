// Focus routing — scope Vimium's j/k to whichever surface is open (ADR 0005).
//
// Vimium tracks a separate `activatedElement` (its own notion of "what j/k
// scrolls"), NOT document.activeElement. It updates activatedElement only on
// DOMActivate (Chromium) or click (Firefox) — see Vimium's scroller.js
// Scroller.init. So calling .focus() on a scroller has zero effect on
// Vimium's scrolling behavior.
//
// To scope j/k to a container we dispatch a DOMActivate (+ click, for
// Firefox parity) on it. activate() does all three: focus for native
// keyboard nav (Tab/arrow-scroll), DOMActivate + click for Vimium.
//
// Declarative routing via MutationObserver avoids wrapping every open/close
// call site (the sidebar toggles from several places; modals close via Esc,
// backdrop click and toggle keys). The observer reacts to the canonical
// state change — body.sidebar-shown toggling, modal nodes added/removed — so
// new call sites automatically participate.
//
// Closing a modal hands j/k back to the scroller that had them: the sidebar
// when settings opened over it, else the PDF. Never to the focused element
// itself: activating the button that opened the modal would press it again.
// Closing the sidebar re-activates the PDF scroller.
//
// Safety re: synthetic click — backdrop "click outside to close" checks
// e.target === backdrop, and the scroll containers are either descendants of
// their backdrop (modals) or on a sibling tree (sidebar), so bubbling won't
// trigger a close.
var MODALS = {
    'pdf2html-settings': '.pdf2html-settings-body',
    'pdf2html-cheatsheet': '.pdf2html-cheatsheet-body',
};

export function createFocusRouting(core) {
    var document = core.document;
    var window = core.window;
    var body = document.body;
    var before = 'main';      // who had the keys when a modal opened

    function setScrollFocus(kind) { body.setAttribute('data-scroll-focus', kind); }
    function isSidebarShown() { return body.classList.contains('sidebar-shown'); }
    function dispatchActivation(el) {
        el.dispatchEvent(new Event('DOMActivate', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }
    function activate(el, kind) {
        if (!el) return;
        if (kind) setScrollFocus(kind);
        el.focus({ preventScroll: true });
        dispatchActivation(el);
    }
    // Handing j/k back to the PDF. The synthetic click can make the
    // text layer materialize a tiny selection range; clear it immediately,
    // but not text the reader has selected, nor the caret that a Shift-click
    // (`press`) extends.
    function activateMain(press) {
        var main = document.getElementById('page-container') || document.body;
        var sel = window.getSelection();
        var kept = !!sel && sel.rangeCount > 0 && main.contains(sel.anchorNode)
            && (!sel.isCollapsed || !!press && press.shiftKey);
        setScrollFocus('main');
        dispatchActivation(main);
        if (!kept && sel && sel.rangeCount > 0) sel.removeAllRanges();
    }
    function activateSidebar() {
        activate(document.getElementById('pdf2html-sidebar-body'), 'sidebar');
    }
    // A sidebar tab switch changes what the sidebar body scrolls.
    function refreshSidebar() {
        if (isSidebarShown() && !isModalScope()) activateSidebar();
    }
    // Not by document.activeElement: a click on a PDF link hands the keys to
    // the page and leaves the focus where it was.
    function isModalScope() { return body.getAttribute('data-scroll-focus') === 'modal'; }
    function isSidebarScope() { return body.getAttribute('data-scroll-focus') === 'sidebar'; }
    function openModal() {
        return document.querySelector(Object.keys(MODALS).map(function (id) { return '#' + id; }).join());
    }
    function activateModal(modal) {
        if (!isModalScope()) before = body.getAttribute('data-scroll-focus');
        activate(modal.querySelector(MODALS[modal.id]), 'modal');
    }
    function restore() {
        var under = openModal();
        if (under) activateModal(under);
        else if (before === 'sidebar' && isSidebarShown()) activateSidebar();
        else activateMain();
    }

    function mount() {
        var pc = document.getElementById('page-container');
        if (pc) pc.addEventListener('mousedown', function (e) { if (isSidebarShown()) activateMain(e); });
        var sidebarBody = document.getElementById('pdf2html-sidebar-body');
        if (sidebarBody) sidebarBody.addEventListener('mousedown', function () { if (isSidebarShown()) activateSidebar(); });

        var wasShown = isSidebarShown();
        new MutationObserver(function () {
            var shown = isSidebarShown();
            if (shown === wasShown) return;
            wasShown = shown;
            if (isModalScope()) before = shown ? 'sidebar' : 'main';
            else if (shown) activateSidebar(); else activateMain();
        }).observe(body, { attributes: true, attributeFilter: ['class'] });

        new MutationObserver(function (mutations) {
            mutations.forEach(function (m) {
                for (var i = 0; i < m.addedNodes.length; i++) {
                    var n = m.addedNodes[i];
                    if (n instanceof HTMLElement && MODALS[n.id]) activateModal(n);
                }
                for (var j = 0; j < m.removedNodes.length; j++) {
                    var r = m.removedNodes[j];
                    if (r instanceof HTMLElement && MODALS[r.id]) restore();
                }
            });
        }).observe(body, { childList: true });

        setScrollFocus(isSidebarShown() ? 'sidebar' : 'main');
    }

    return { mount: mount, refreshSidebar: refreshSidebar, isSidebarScope: isSidebarScope, isModalScope: isModalScope };
}
