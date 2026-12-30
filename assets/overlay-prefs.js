// Viewer preferences: the one owner of global setting keys, defaults and
// parsing. The palette, the settings modal and the features read and write
// through here, and features follow changes with onChange() instead of being
// poked through globals or hidden form inputs. A change made in another reader
// tab arrives as a `storage` event and reaches the same listeners.
//
// Per-document state (zoom, reading position, marks) is not a preference and
// stays with its module.
export function createPreferences(storage, window) {
    function flag(key, defaultOn) {
        return {
            key: key,
            parse: function (raw) { return raw === null ? defaultOn : raw === '1'; },
            format: function (on) { return on ? '1' : '0'; },
        };
    }
    var SPECS = {
        // Keep the caret on the centre line (Vim `scrolloff=999`).
        liveReload: flag('pdf2html-live-reload', true),
        pinned: flag('pdf2html-pinned', true),
        // Scrolloff band as a fraction of the viewport, 0–0.5.
        scrollOff: {
            key: 'pdf2html-scrolloff',
            parse: function (raw) { return clampScrollOff(raw === null ? 0.25 : parseFloat(raw)); },
            format: function (f) { return String(clampScrollOff(f)); },
        },
        searchCaseSensitive: flag('pdf2html-search-case', false),
        escClearsSelection: flag('pdf2html-esc-clears', true),
        // Stored inverted for compatibility with existing localStorage.
        pageCounterVisible: {
            key: 'pdf2html-pageno-hidden',
            parse: function (raw) { return raw === '0'; },
            format: function (on) { return on ? '0' : '1'; },
        },
        // Show the page counter for a moment on each page change while it is
        // otherwise hidden.
        pageCounterBrief: flag('pdf2html-pageno-brief', true),
        // Invert the pages for reading in the dark.
        darkPages: flag('pdf2html-dark-pages', false),
        sidebarTab: {
            key: 'pdf2html-sidebar-tab',
            parse: function (raw) { return raw === 'thumbs' || raw === 'pins' ? raw : 'outline'; },
            format: String,
        },
    };
    var listeners = {};
    var told = {};            // name -> the value its listeners last heard

    function clampScrollOff(f) {
        if (!isFinite(f) || f < 0) return 0;
        return Math.min(0.5, f);
    }
    function spec(name) {
        var s = SPECS[name];
        if (!s) throw new Error('unknown preference: ' + name);
        return s;
    }
    function read(key) {
        try { return storage.getItem(key); } catch (e) { return null; }
    }

    function get(name) {
        var s = spec(name);
        return s.parse(read(s.key));
    }
    function set(name, value) {
        var s = spec(name);
        try { storage.setItem(s.key, s.format(value)); } catch (e) { /* storage full or blocked: the caller gets the old value back */ }
        tell(name);
        return get(name);
    }
    function tell(name) {
        var value = get(name);
        if (!listeners[name] || value === told[name]) return;
        told[name] = value;
        listeners[name].forEach(function (fn) { fn(value); });
    }
    function toggle(name) { return set(name, !get(name)); }
    function onChange(name, fn) {
        spec(name);
        if (!listeners[name]) { listeners[name] = []; told[name] = get(name); }
        listeners[name].push(fn);
    }
    // Without a key the whole storage was cleared.
    window.addEventListener('storage', function (e) {
        Object.keys(listeners).forEach(function (name) {
            if (e.key === null || e.key === SPECS[name].key) tell(name);
        });
    });

    return { get: get, set: set, toggle: toggle, onChange: onChange };
}
