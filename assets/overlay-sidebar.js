// Sidebar: toggle, header, Outline / Pages / Pins tabs, keyboard list navigation,
// and the page shift that keeps pages clear of it.
//
//   #sidebar                       (reader shell)
//     #pdf2html-sidebar-head       title + author/pages, close button
//     #pdf2html-sidebar-tabs       Outline / Pages tab buttons
//     #pdf2html-sidebar-body       the scroller Vimium j/k targets
//       #outline                   (reader shell, moved in)
//       #pdf2html-thumbs           page cards
//     #pdf2html-sidebar-footer     Settings + Help buttons
//
// Outline and Pages follow the reading position (active row) and offer a second,
// temporary keyboard selection: Ctrl-j/k or ↓/↑ move it, Enter jumps to it.
// The selection is only drawn while it differs from the active row.
import { el, svgIcon, ICONS, isInputTarget, followViewport } from './overlay-dom.js';

export function createSidebar(core) {
    var document = core.document;
    var window = core.window;
    var fetch = core.fetch;
    var prefs = core.prefs;
    var focus = core.focus;
    var navigation = core.navigation;
    var documentModel = core.documentModel;
    var entryHash = core.entryHash;
    var openSettings = core.openSettings;
    var toggleCheatsheet = core.toggleCheatsheet;
    var requestAnimationFrame = core.requestAnimationFrame;

    var panels = {};
    var bodyEl = null;
    var prepareHeader = null;

    function isShown() { return document.body.classList.contains('sidebar-shown'); }
    function setShown(on) { document.body.classList.toggle('sidebar-shown', on); }
    function toggle() { setShown(!isShown()); }
    function currentTab() { return document.body.getAttribute('data-sidebar-tab') || 'outline'; }
    function tabVisible(name) { return isShown() && currentTab() === name; }

    function setTab(name) {
        name = ['outline', 'thumbs', 'pins'].indexOf(name) >= 0 ? name : 'outline';
        prefs.set('sidebarTab', name);
        document.body.setAttribute('data-sidebar-tab', name);
        var tabs = document.querySelectorAll('#pdf2html-sidebar-tabs .pdf2html-sidebar-tab');
        for (var i = 0; i < tabs.length; i++) tabs[i].classList.toggle('active', tabs[i].dataset.tab === name);
        // Re-activate the sidebar body so Vimium j/k scrolls the newly
        // visible tab.
        focus.refreshSidebar();
    }

    // ------------------------------------------------------------------ chrome
    function mountToggleButton() {
        var button = el('button', {
            id: 'pdf2html-toggle',
            title: 'Toggle sidebar (⌘. or ⌘B)',
            'aria-label': 'Toggle sidebar',
            html: svgIcon(ICONS.sidebar, 16),
            onClick: toggle,
        });
        document.body.appendChild(button);
        var sidebar = document.getElementById('sidebar');
        followViewport(window.visualViewport, function (transform) {
            button.style.transform = transform;
            if (sidebar) sidebar.style.transform = transform;
        });
    }

    function mountChrome() {
        var sidebar = document.getElementById('sidebar');
        if (!sidebar) return false;
        var outline = document.getElementById('outline');

        var tabs = el('div', { id: 'pdf2html-sidebar-tabs' }, [
            el('button', {
                class: 'pdf2html-sidebar-tab', dataset: { tab: 'outline' },
                html: svgIcon(ICONS.outline, 13) + '<span>Outline</span>',
                onClick: function () { setTab('outline'); },
            }),
            el('button', {
                class: 'pdf2html-sidebar-tab', dataset: { tab: 'thumbs' },
                html: svgIcon(ICONS.grid, 13) + '<span>Pages</span>',
                onClick: function () { setTab('thumbs'); },
            }),
            el('button', { class: 'pdf2html-sidebar-tab', dataset: { tab: 'pins' }, onClick: function () { setTab('pins'); } }, 'Pins'),
        ]);
        // tabindex=-1 makes the body a valid activeElement target, so Vimium's
        // j/k scroll scopes to the sidebar (see overlay-focus.js).
        bodyEl = el('div', { id: 'pdf2html-sidebar-body', tabindex: '-1' });
        if (outline && outline.parentElement === sidebar) bodyEl.appendChild(outline);
        bodyEl.appendChild(el('div', { id: 'pdf2html-thumbs' }));
        bodyEl.appendChild(el('div', { id: 'pdf2html-pins' }));

        var footer = el('div', { id: 'pdf2html-sidebar-footer' }, [
            el('button', {
                class: 'pdf2html-sidebar-footer-btn', title: 'Settings (:set)', onClick: openSettings,
                html: svgIcon(ICONS.settings, 14) + '<span class="label">Settings</span><span class="shortcut">:set</span>',
            }),
            el('button', {
                class: 'pdf2html-sidebar-footer-btn icon-only', title: 'Keyboard shortcuts (?)',
                onClick: function () { toggleCheatsheet(); }, html: svgIcon(ICONS.help, 14),
            }),
        ]);

        var titleEl = el('div', { class: 'doc-title' }, document.title || 'Document');
        var metaEl = el('div', { class: 'doc-meta' });
        var head = el('div', { id: 'pdf2html-sidebar-head' }, [
            el('div', { class: 'doc-text' }, [titleEl, metaEl]),
            el('button', {
                class: 'pdf2html-sidebar-close', title: 'Close sidebar (⌘. or ⌘B)',
                onClick: function () { setShown(false); }, html: svgIcon(ICONS.sidebar, 15),
            }),
        ]);

        sidebar.insertBefore(head, sidebar.firstChild);
        sidebar.appendChild(tabs);
        sidebar.appendChild(bodyEl);
        sidebar.appendChild(footer);
        prepareHeader = function () {
            prepareHeader = null;
            loadHeaderMeta(metaEl);
        };
        // The tab title is the document's name (a name from :rename, else a
        // usable title); the title in the PDF's own data can be
        // "Microsoft Word - draft2.doc". A stream or :rename sets it later.
        new MutationObserver(function () { titleEl.textContent = document.title || 'Document'; })
            .observe(document.head, { childList: true, characterData: true, subtree: true });
        if (isShown()) prepareHeader();
        return true;
    }

    // Author and page count from /<hash>/meta.json.
    function loadHeaderMeta(metaEl) {
        var hash = entryHash();
        if (!hash) return;
        fetch('/' + hash + '/meta.json', { cache: 'no-cache' }).then(function (r) {
            return r.ok ? r.json() : null;
        }).then(function (m) {
            if (!m) return;
            var parts = [];
            if (m.author) parts.push(String(m.author));
            if (m.pages) parts.push(String(m.pages) + ' pages');
            metaEl.textContent = parts.join(' · ');
        }).catch(function () {});
    }

    // ---------------------------------------------------------------- outline
    function mountOutlinePanel() {
        var outline = document.getElementById('outline');
        var entries = navigation.entries();
        if (!outline || !bodyEl || !entries.length) return null;

        var collapsed = core.documentState.get('outline') || {};
        var opened = {};          // branches open for the reading position: not a choice to remember
        var branches = new Map(), parents = new Map(), byLi = new Map(), visibleCache = null;
        entries.forEach(function (e) { byLi.set(e.link.closest('li'), e); });
        entries.forEach(function (e) {
            var li = e.link.closest('li'), ul = li && Array.from(li.children).find(function (c) { return c.tagName === 'UL'; });
            var parent = li && li.parentElement.closest('li');
            parents.set(e, byLi.get(parent));
            if (!ul) return;
            var depth = 0, ancestor = parent;
            while (ancestor) { depth++; ancestor = ancestor.parentElement.closest('li'); }
            var key = String(e.index);
            var button = el('button', { class: 'pdf2html-disclosure', title: 'Expand or collapse ' + e.label,
                onClick: function (ev) { ev.stopPropagation(); toggleBranch(e); } });
            li.insertBefore(button, e.link); li.classList.add('pdf2html-branch');
            branches.set(e, { ul: ul, button: button, key: key, defaultClosed: depth >= 1 });
        });
        function applyBranches() {
            visibleCache = null;
            branches.forEach(function (b) {
                var closed = !opened[b.key] && (Object.prototype.hasOwnProperty.call(collapsed, b.key) ? collapsed[b.key] : b.defaultClosed);
                b.ul.hidden = closed; b.button.textContent = closed ? '▸' : '▾';
                b.button.setAttribute('aria-expanded', String(!closed));
            });
        }
        function toggleBranch(e, closed) {
            var b = branches.get(e); if (!b) return false;
            collapsed[b.key] = closed == null ? !b.ul.hidden : closed;
            delete opened[b.key];
            applyBranches(); core.documentState.set('outline', collapsed); return true;
        }
        function visibleEntries() { return visibleCache || (visibleCache = entries.filter(function (e) { return !e.link.closest('ul[hidden]'); })); }
        core.documentState.onChange('outline', function (v) { collapsed = v || {}; applyBranches(); openAncestors(activeEntry); });
        function openAncestors(e) {
            var changed = false;
            for (var parent = parents.get(e); parent; parent = parents.get(parent)) {
                var b = branches.get(parent); if (b && b.ul.hidden) { opened[b.key] = true; changed = true; }
            }
            if (changed) applyBranches();
        }
        // The row itself, or the closed branch it is in.
        function onScreen(e) {
            while (parents.get(e) && visibleEntries().indexOf(e) < 0) e = parents.get(e);
            return e;
        }
        applyBranches();
        var activeEntry = null;
        var selected = null;
        var raf = null;
        var placed = null;        // where the overlay itself scrolled the list to

        var lastActive = null, lastSelected = null;
        function sync() {
            [lastActive, lastSelected].forEach(function (e) {
                if (e) e.link.classList.remove('pdf2html-active', 'pdf2html-selected');
            });
            if (activeEntry) activeEntry.link.classList.add('pdf2html-active');
            if (selected && selected !== activeEntry) selected.link.classList.add('pdf2html-selected');
            lastActive = activeEntry; lastSelected = selected;
        }
        function intoView(entry) {
            entry.link.scrollIntoView({ block: 'nearest' });
            placed = bodyEl.scrollTop;
        }
        function setActive(entry) {
            if (entry === activeEntry) return;
            if (selected === activeEntry) selected = entry;
            activeEntry = entry;
            openAncestors(entry);
            sync();
            if (entry) intoView(entry);
        }
        // Keyboard moves keep the selected row at 35% of the sidebar height.
        function anchorY() {
            var r = bodyEl.getBoundingClientRect();
            return r.top + r.height * 0.35;
        }
        function nearestToAnchor() {
            var box = bodyEl.getBoundingClientRect(), y = anchorY(), best = null, bestDist = Infinity;
            for (var i = 0; i < entries.length; i++) {
                if (entries[i].link.closest('ul[hidden]')) continue;
                var r = entries[i].link.getBoundingClientRect();
                if (r.bottom < box.top || r.top > box.bottom) continue;
                var dist = Math.abs(r.top + r.height / 2 - y);
                if (dist < bestDist) { best = entries[i]; bestDist = dist; }
            }
            return best;
        }
        function scrollToAnchor(entry) {
            var r = entry.link.getBoundingClientRect();
            bodyEl.scrollTop += r.top + r.height / 2 - anchorY();
            placed = bodyEl.scrollTop;
        }

        document.addEventListener('pdf2html-chapter-change', function (e) {
            setActive(e.detail && e.detail.entry || null);
        });
        // The current chapter may already be known on a streamed cover.
        setActive(navigation.chapter());
        // A free sidebar scroll moves the selection with it.
        bodyEl.addEventListener('scroll', function () {
            if (raf) return;
            raf = requestAnimationFrame(function () {
                raf = null;
                if (!tabVisible('outline')) return;
                if (bodyEl.scrollTop === placed) return;
                placed = null;
                selected = nearestToAnchor();
                sync();
            });
        }, { passive: true });
        // Clicks take the same jump path as Enter (the entry's point plus
        // the explicit-pick rule), not the browser's anchor scroll.
        outline.addEventListener('click', function (e) {
            var link = e.target.closest && e.target.closest('a[href^="#pf"]');
            var entry = link && entries.filter(function (x) { return x.link === link; })[0];
            if (!entry) return;
            e.preventDefault();
            e.stopPropagation();
            selected = null;
            navigation.gotoEntry(entry);
            sync();
        }, true);

        return {
            branch: function (dir) {
                var e = onScreen(selected || activeEntry || entries[0]), b = branches.get(e);
                if (dir > 0 && b && b.ul.hidden) toggleBranch(e, false);
                else if (dir < 0 && b && !b.ul.hidden) toggleBranch(e, true);
                else if (dir < 0 && parents.get(e)) { selected = parents.get(e); sync(); scrollToAnchor(selected); }
                else if (dir > 0 && b) { selected = visibleEntries()[visibleEntries().indexOf(e) + 1] || e; sync(); scrollToAnchor(selected); }
                return true;
            },
            onShow: function () {
                selected = activeEntry;
                sync();
                if (activeEntry) intoView(activeEntry);
            },
            move: function (dir) {
                var from = onScreen(selected || nearestToAnchor() || activeEntry || entries[0]);
                var visible = visibleEntries();
                var idx = Math.max(0, Math.min(visible.length - 1, visible.indexOf(from) + dir));
                selected = visible[idx];
                sync();
                scrollToAnchor(selected);
            },
            commit: function () {
                if (!selected) return false;
                var entry = selected;
                selected = null;
                navigation.gotoEntry(entry);
                sync();
                return true;
            },
        };
    }

    // ------------------------------------------------------------- thumbnails
    // Thumbnails are small rasters of each page, rendered by the daemon on
    // demand (/r/<hash>/p/<page>/240.png).
    function mountThumbsPanel() {
        var host = document.getElementById('pdf2html-thumbs');
        var pages = documentModel.pages();
        if (!host || !pages.length) return null;
        var hash = entryHash();
        var thumbBase = !hash ? null : '/r/' + hash + '/p/';
        var thumbSuffix = '/240.png';
        var cards = [];

        pages.forEach(function (pf, idx) {
            var pageNum = documentModel.pageNumber(pf) || idx + 1;
            var inner = el('div', { class: 'thumb-page' }, [
                el('div', {
                    class: 'thumb-skeleton',
                    html: '<div class="l1"></div><div class="l2"></div><div class="l3"></div>'
                        + '<div class="l2"></div><div class="l1"></div><div class="l3"></div>'
                        + '<div class="l2"></div>',
                }),
            ]);
            if (thumbBase) {
                // Native lazy loading: only fetched once the card nears the
                // viewport, so unbrowsed Pages tabs cost nothing.
                var img = new Image();
                img.className = 'thumb-img';
                img.loading = 'lazy';
                img.decoding = 'async';
                img.alt = 'Page ' + pageNum;
                img.addEventListener('load', function () { inner.classList.add('has-img'); });
                core.daemon.setImage(img, thumbBase + pageNum + thumbSuffix);
                inner.appendChild(img);
            }
            var card = el('button', {
                class: 'pdf2html-thumb', title: 'Page ' + pageNum, dataset: { page: String(pageNum) },
                onClick: function () { selected = null; navigation.gotoPage(pageNum, false); sync(); },
            }, [el('div', { class: 'thumb-stack' }, [inner, el('div', { class: 'thumb-label' }, String(pageNum))])]);
            host.appendChild(card);
            cards.push(card);
        });

        var activePage = navigation.page();
        var selected = null;

        function card(page) { return cards[page - 1] || null; }
        function sync() {
            for (var i = 0; i < cards.length; i++) {
                var page = i + 1;
                var on = page === activePage;
                cards[i].classList.toggle('active', on);
                if (on) cards[i].setAttribute('aria-current', 'page');
                else cards[i].removeAttribute('aria-current');
                cards[i].classList.toggle('pdf2html-selected', page === selected && !on);
            }
        }
        function center(page) {
            var c = card(page);
            if (c) c.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        }

        document.addEventListener('pdf2html-page-change', function (e) {
            activePage = e.detail && e.detail.page || activePage;
            sync();
            if (tabVisible('thumbs')) center(activePage);
        });
        sync();

        return {
            onShow: function () { selected = null; sync(); center(activePage); },
            move: function (dir) {
                selected = Math.max(1, Math.min(cards.length, (selected || activePage || 1) + dir));
                sync();
                center(selected);
            },
            commit: function () {
                if (!selected) return false;
                var page = selected;
                selected = null;
                navigation.gotoPage(page, false);
                sync();
                return true;
            },
        };
    }

    function mountPinsPanel() {
        var host = document.getElementById('pdf2html-pins'), selected = 0;
        var images = new Map();   // one per pin, kept while the rows are drawn anew
        function pinImage(key, src) {
            var img = images.get(key);
            if (!img) {
                images.set(key, img = el('img', { loading: 'lazy', alt: '' }));
                core.daemon.setImage(img, src);
            }
            return img;
        }
        function pinKey(p) { return (p.id || p.ts) + ' ' + p.page; }
        function render() {
            var pins = core.pins.list(); host.replaceChildren();
            var keys = pins.map(pinKey);
            images.forEach(function (img, key) {
                if (keys.indexOf(key) >= 0) return;
                images.delete(key);
                core.daemon.release(img.src);
            });
            selected = Math.max(0, Math.min(selected, pins.length - 1));
            if (!pins.length) host.appendChild(el('p', { class: 'pdf2html-pins-empty' }, 'No pins yet. Type :pin or press Ctrl-Shift-P to save this spot.'));
            pins.forEach(function (p, idx) {
                var hash = entryHash(), src = '/r/' + hash + '/p/' + p.page + '/240.png';
                var jump = el('button', { class: 'pdf2html-pin-jump', title: 'Pin ' + p.number + ' · ' + p.title,
                    onClick: function () { core.pins.jump(p.number); } }, [
                    pinImage(pinKey(p), src),
                    el('span', { class: 'pdf2html-pin-copy' }, [
                        el('strong', {}, p.number + ' · ' + p.title),
                        el('span', {}, (p.section ? p.section + ' · ' : '') + 'p. ' + p.page),
                    ]),
                ]);
                var row = el('div', { class: 'pdf2html-pin-row' + (idx === selected ? ' pdf2html-selected' : '') }, [jump,
                    el('button', { class: 'pdf2html-pin-remove', title: 'Remove pin ' + p.number,
                        onClick: function () { core.pins.remove(p.number); } }, '×')]);
                host.appendChild(row);
            });
        }
        core.pins.onChange(render); render();
        return { onShow: render, move: function (dir) { selected += dir; render(); var row = host.children[selected]; if (row) row.scrollIntoView({ block: 'nearest' }); },
            commit: function () { var p = core.pins.list()[selected]; if (!p) return false; core.pins.jump(p.number); return true; } };
    }

    // ------------------------------------------------------------------- keys
    // After the arrow keys or the mouse, Enter means the selection again.
    function listFocus() { bodyEl.focus({ preventScroll: true }); }
    function mountKeys() {
        bodyEl.addEventListener('click', function (e) { if (e.detail) listFocus(); }, true);
        document.addEventListener('keydown', function (e) {
            if (isInputTarget(e.target)) return;
            // `!e.shiftKey` matters: ⌘⇧. is the page-counter toggle and on
            // some layouts (e.g. Norwegian) e.key still reads '.' with shift
            // held, so without this guard both handlers fire.
            if (e.metaKey && !e.shiftKey && !e.ctrlKey && !e.altKey
                && (e.key === '.' || e.key === 'b' || e.key === 'B')) {
                e.preventDefault();
                toggle();
                return;
            }
            var left = e.key === 'ArrowLeft' || e.key === 'h';
            var right = e.key === 'ArrowRight' || e.key === 'l';
            if ((left || right) && !e.metaKey && !e.altKey && !e.shiftKey && isShown() && !focus.isModalScope()) {
                e.preventDefault();
                if (!e.ctrlKey && currentTab() === 'outline' && focus.isSidebarScope() && panels.outline) { panels.outline.branch(left ? -1 : 1); listFocus(); }
                else {
                    var names = ['outline', 'thumbs', 'pins'], idx = names.indexOf(currentTab());
                    setTab(names[(idx + (left ? 2 : 1)) % 3]);
                }
            }
        });

        // List navigation inside the visible tab. Window capture so it runs
        // before Vimium sees Ctrl-j/k or Enter.
        window.addEventListener('keydown', function (e) {
            if (e.metaKey || e.altKey || e.shiftKey) return;
            if (isInputTarget(e.target) || !isShown() || !focus.isSidebarScope()) return;
            var panel = panels[currentTab()];
            if (!panel) return;
            var down = (e.ctrlKey && (e.key === 'j' || e.key === 'J')) || (!e.ctrlKey && e.key === 'ArrowDown');
            var up = (e.ctrlKey && (e.key === 'k' || e.key === 'K')) || (!e.ctrlKey && e.key === 'ArrowUp');
            var handled = false;
            if (down || up) { panel.move(down ? 1 : -1); listFocus(); handled = true; }
            // A button or row that has the focus gets its own Enter.
            else if (!e.ctrlKey && e.key === 'Enter' && !e.target.closest?.('a, button')) handled = panel.commit();
            if (handled) {
                e.preventDefault();
                e.stopImmediatePropagation();
            }
        }, true);
    }

    // Keep the sidebar fixed on the left, but only shift the pages once it
    // has used up the natural left gutter around the centered page — like a
    // native browser side panel, rather than re-centering the document.
    function mountLayout() {
        var sidebar = document.getElementById('sidebar');
        var root = documentModel.container();
        var pages = documentModel.pages();
        if (!sidebar || !root || !pages.length) return;
        var widest = null;
        var GUTTER = 14;
        var raf = null;
        var settleFrames = 0;
        var currentShift = 0;

        function apply() {
            var shift = 0;
            if (isShown()) {
                if (!widest) widest = pages.reduce(function (w, p) {
                    return parseFloat(p.style.width) > parseFloat(w.style.width) ? p : w;
                }, pages[0]);
                // A page wider than the window starts at its left edge.
                var naturalLeft = Math.max(0, (root.getBoundingClientRect().width - widest.getBoundingClientRect().width) / 2);
                // Panning the magnified view must not shift the PDF.
                var width = sidebar.getBoundingClientRect().width * (window.visualViewport?.scale || 1);
                shift = Math.max(0, Math.round(width + GUTTER - naturalLeft));
            }
            if (shift === currentShift) return;
            currentShift = shift;
            document.documentElement.style.setProperty('--pdf2html-page-shift', shift + 'px');
            document.body.classList.toggle('pdf2html-page-shifted', shift > 0);
            document.dispatchEvent(new CustomEvent('pdf2html-page-shift-change'));
        }
        // Re-measure for a few frames: the sidebar can still be settling.
        function step() {
            raf = null;
            apply();
            if (settleFrames > 0) { settleFrames -= 1; raf = requestAnimationFrame(step); }
        }
        function sched() {
            settleFrames = Math.max(settleFrames, 6);
            if (!raf) raf = requestAnimationFrame(step);
        }
        new MutationObserver(sched).observe(document.body, { attributes: true, attributeFilter: ['class'] });
        document.addEventListener('pdf2html-viewport-change', sched);
        // The true page sizes of a streamed document replace estimates.
        document.addEventListener('pdf2html-rescaled', function (e) {
            if (e.detail.refit) { widest = null; sched(); }
        });
        window.addEventListener('resize', sched);
        sched();
    }

    function mount() {
        mountToggleButton();
        if (!mountChrome()) return;
        panels.outline = mountOutlinePanel();
        if (!panels.outline) document.addEventListener('pdf2html-outline-ready', function () {
            panels.outline = mountOutlinePanel();
            if (panels.outline && tabVisible('outline')) panels.outline.onShow();
        }, { once: true });
        // Thousands of thumbnail nodes need not exist before Pages opens.
        // Its constructor reads the current page even after an earlier jump.
        panels.pins = mountPinsPanel();
        setTab(prefs.get('sidebarTab'));
        mountKeys();
        mountLayout();

        // Showing a tab re-syncs its selection to the reading position.
        var last = null;
        new MutationObserver(function () {
            var visible = isShown() ? currentTab() : null;
            if (visible === last) return;
            last = visible;
            if (visible && prepareHeader) prepareHeader();
            if (visible === 'thumbs' && !panels.thumbs) panels.thumbs = mountThumbsPanel();
            if (visible && panels[visible]) panels[visible].onShow();
        }).observe(document.body, { attributes: true, attributeFilter: ['class', 'data-sidebar-tab'] });
    }

    return { showPins: function () { setShown(true); setTab('pins'); }, mount: mount, toggle: toggle, isShown: isShown, close: function () { setShown(false); } };
}
