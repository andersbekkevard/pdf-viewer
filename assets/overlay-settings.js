// Settings modal — `:set`, the sidebar footer button, or ⌘,. Every control
// reads and writes the same preferences and zoom that the palette commands
// use, so the two surfaces cannot disagree.
import { closeOnBackdrop, el } from './overlay-dom.js';

export function createSettings(core) {
    var document = core.document;
    var prefs = core.prefs;
    var zoom = core.zoom;
    // Draws the open controls again; keys and other tabs change the same values.
    var follow = null, switches = [];
    ['darkPages', 'pageCounterVisible', 'pageCounterBrief', 'scrollOff', 'pinned', 'searchCaseSensitive', 'escClearsSelection']
        .forEach(function (name) { prefs.onChange(name, function () { if (isOpen()) follow(); }); });
    document.addEventListener('pdf2html-viewport-change', function () { if (isOpen()) follow(); });

    function isOpen() { return !!document.getElementById('pdf2html-settings'); }
    function close() {
        var ex = document.getElementById('pdf2html-settings');
        if (!ex) return false;
        ex.remove();
        return true;
    }

    function toggle() {
        if (close()) return;
        var bd = el('div', {
            id: 'pdf2html-settings',
            class: 'pdf2html-modal-backdrop',
        });
        closeOnBackdrop(bd, close);
        var card = el('div', { class: 'pdf2html-settings-card' });
        card.appendChild(el('div', { class: 'pdf2html-settings-head' }, [
            el('div', {}, [el('h2', {}, 'Settings'), el('div', { class: 'sub' }, ':set  ·  persisted locally')]),
            el('button', { type: 'button', class: 'close', onClick: close, 'aria-label': 'Close settings', html: '<span class="pdf2html-kbd sm">Esc</span> to close' }),
        ]));

        var body = el('div', { class: 'pdf2html-settings-body', tabindex: '-1' });

        switches = [];
        // The slider shows the effective zoom, including an auto-fit result.
        // Moving it switches this document to a manual zoom.
        // The usual range, wider when the page is beyond it (a slide, a close look).
        // The browser counts the stops from `min`: whole tenths, so 1.0 stays one.
        var zoomSlider = slider(0.6, 2.5, 0.1, zoom.current(), formatZoom, function (v) { zoom.set(v); });
        function syncZoom() {
            var value = Math.round(zoom.current() * 100) / 100, input = zoomSlider.input;
            input.min = String(Math.min(input.min, Math.floor(value * 10) / 10));
            input.max = String(Math.max(input.max, Math.ceil(value * 10) / 10));
            zoomSlider.setValue(value);
        }
        syncZoom();
        body.appendChild(group('Appearance', [
            row('Zoom', 'Page scale (:zoom N | auto)', zoomSlider.wrap),
            row('Dark pages', 'Option+N or :dark inverts the pages for reading at night', prefSwitch('darkPages')),
        ]));

        // Pin locks the scrolloff slider at 50%; unpinning restores the
        // stored band.
        var scrollOffSlider = slider(0, 50, 1, Math.round(prefs.get('scrollOff') * 100), formatPercent,
            function (v) { prefs.set('scrollOff', v / 100); });
        function syncScrollOff() {
            var pinned = prefs.get('pinned');
            scrollOffSlider.setValue(pinned ? 50 : Math.round(prefs.get('scrollOff') * 100));
            scrollOffSlider.input.disabled = pinned;
        }
        follow = function () {
            syncZoom();
            syncScrollOff();
            switches.forEach(function (render) { render(); });
        };
        syncScrollOff();

        body.appendChild(group('Behavior', [
            row('Always show page counter', 'Toggle with ⌘⇧. or :counter', prefSwitch('pageCounterVisible')),
            row('Show counter on page changes', 'Fades after the last page change', prefSwitch('pageCounterBrief')),
            row('Scrolloff', 'Auto-scroll when cursor enters ±N% band (:so N)', scrollOffSlider.wrap),
            row('Pin cursor to center', ':cursorpin · locks scrolloff to 50%', prefSwitch('pinned')),
            row('Case-sensitive search', ':case · / matches exact casing', prefSwitch('searchCaseSensitive')),
            row('Escape clears selection', 'Esc with no overlay open clears the text selection', prefSwitch('escClearsSelection')),
        ]));

        card.appendChild(body);
        bd.appendChild(card);
        document.body.appendChild(bd);
    }

    function group(title, rows) {
        return el('div', { class: 'pdf2html-settings-group' }, [el('h4', {}, title)].concat(rows));
    }
    function row(label, hint, control) {
        return el('div', { class: 'pdf2html-settings-row' }, [
            el('div', {}, [el('div', { class: 'label' }, label), hint ? el('div', { class: 'hint' }, hint) : null]),
            control,
        ]);
    }
    function prefSwitch(name) {
        var sw = el('button', { type: 'button', class: 'pdf2html-switch', role: 'switch' });
        function render() {
            var on = prefs.get(name);
            sw.classList.toggle('on', on);
            sw.setAttribute('aria-checked', on ? 'true' : 'false');
        }
        render();
        switches.push(render);
        sw.addEventListener('click', function () { prefs.toggle(name); render(); });
        return sw;
    }
    function slider(min, max, step, value, format, onChange) {
        var readout = el('span', { class: 'pdf2html-slider-readout' }, format(value));
        var input = el('input', {
            type: 'range', class: 'pdf2html-slider-input',
            min: String(min), max: String(max), step: String(step), value: String(value),
        });
        input.addEventListener('input', function () {
            var v = parseFloat(input.value);
            readout.textContent = format(v);
            onChange(v);
        });
        return {
            wrap: el('div', { class: 'pdf2html-slider-wrap' }, [input, readout]),
            input: input,
            setValue: function (v) { input.value = String(v); readout.textContent = format(v); },
        };
    }
    function formatZoom(v) { return (Math.round(v * 10) / 10).toFixed(1) + '×'; }
    function formatPercent(v) { return Math.round(v) + '%'; }

    return { toggle: toggle, close: close, isOpen: isOpen };
}
