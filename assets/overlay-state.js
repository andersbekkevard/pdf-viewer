// Per-document state: position, marks and zoom, shared through the daemon.
//
// localStorage is per origin and per browser, so on its own a document's
// state differs between localhost and 127.0.0.1, and between browser
// profiles. The daemon keeps the shared copy (daemon/state.py); localStorage
// stays the synchronous copy that first paint and resume read.
//
//   get(key)          synchronous read of the in-memory copy
//   set(key, value)   memory + localStorage now, daemon PUT debounced
//   onChange(key, fn) fn(value) when the daemon copy replaces the local one
//   sync()            sends all it holds, with the times it was written
//   ready             resolves once the first daemon read merged (or failed,
//                     or takes long)
//   answered()        whether the daemon's copy, if it keeps one, is merged
//
// Merge rule: last writer wins by ts (ms); marks merge per letter by each
// mark's own ts, with `{deleted: true, ts}` tombstones for cleared marks;
// pins merge one by one (mergePins). The daemon merges by the same rules
// (daemon/state.py), and scripts/tests/test_state_sync.cjs runs the two
// against each other: nothing saved in one tab may be lost through another.
// On load, anything the browser holds that is newer than the daemon copy is
// pushed — that is how existing localStorage state on either origin
// migrates. A daemon without the state routes (detected via /openapi.json,
// so no 404 reaches the console) or no daemon at all leaves localStorage as
// the only store, as before.
//
// localStorage layout (unchanged formats, so a rollback still reads them):
//   pdf2html-position:<hash>  {page, anchor?: {page, x, y}, ts}
//   pdf2html-marks:<hash>     {letter: {page, label, ts} | {deleted, ts}}
//   pdf2html-pins:<hash>      {value: [{id, number, page, ts, …} | {removed: id, ts}], ts}
//   pdf2html-zoom:<hash>      'auto' | '<number>'  (ts in pdf2html-zoom-ts:<hash>)
export function createDocumentState(core) {
    var fetch = core.fetch;
    var storage = core.storage;
    var window = core.window;
    var hash = core.entryHash();

    var PUT_DELAY = 800;
    var READY_TIMEOUT = 2000;
    var RETRY_DELAYS = [5000, 20000, 60000, 300000];
    var REMOVED_PINS = 500;   // as in daemon/state.py
    var ROUTE_RE = /^\/entry\/\{[^}]+\}\/state$/;

    var memory = {};          // key -> {value, ts}
    var listeners = {};       // key -> [fn]
    var dirty = {};           // key -> true while a PUT is owed
    var available = null;     // null not asked or no answer yet, true routes present, false local only
    var putTimer = null, connecting = null, failures = 0;
    var hiding = false;       // the page is going away: see the end of 'sync'

    // ------------------------------------------------------------ local copy
    function readJSON(k) {
        try { return JSON.parse(storage.getItem(k) || 'null'); } catch (_) { return null; }
    }
    function stamp(v) { return typeof v === 'number' && isFinite(v) && v >= 0 ? v : 0; }
    // Keep a page-only record useful if an older reader wrote it or a
    // damaged anchor cannot be used. A small negative y is the page gap.
    function position(v) {
        if (!v || !Number.isSafeInteger(v.page) || v.page < 1) return null;
        var result = { page: v.page }, a = v.anchor;
        if (a && Number.isSafeInteger(a.page) && a.page > 0 && a.page <= v.page &&
            Number.isFinite(a.y) && a.y >= -1 && a.y <= 1 &&
            Number.isFinite(a.x) && a.x >= -1 && a.x <= 1) {
            result.anchor = { page: a.page, y: a.y, x: a.x };
        }
        return result;
    }
    function marksTs(marks) {
        var ts = 0;
        for (var l in marks) if (marks[l]) ts = Math.max(ts, stamp(marks[l].ts));
        return ts;
    }
    var codecs = {
        pins: jsonCodec('pins'),
        outline: jsonCodec('outline'),
        position: {
            load: function () {
                var v = readJSON('pdf2html-position:' + hash);
                var saved = position(v);
                return saved ? { value: saved, ts: stamp(v.ts) } : null;
            },
            save: function (row) {
                storage.setItem('pdf2html-position:' + hash, JSON.stringify(Object.assign({ ts: row.ts }, row.value)));
            },
        },
        marks: {
            load: function () {
                var v = readJSON('pdf2html-marks:' + hash);
                return v && typeof v === 'object' ? { value: v, ts: marksTs(v) } : null;
            },
            save: function (row) { storage.setItem('pdf2html-marks:' + hash, JSON.stringify(row.value)); },
        },
        zoom: {
            load: function () {
                var v = storage.getItem('pdf2html-zoom:' + hash);
                if (v === null) return null;
                return { value: v, ts: stamp(parseFloat(storage.getItem('pdf2html-zoom-ts:' + hash))) };
            },
            save: function (row) {
                storage.setItem('pdf2html-zoom:' + hash, String(row.value));
                storage.setItem('pdf2html-zoom-ts:' + hash, String(row.ts));
            },
        },
    };
    function jsonCodec(key) {
        return {
            load: function () {
                var row = readJSON('pdf2html-' + key + ':' + hash);
                // Pins saved before labels had a limit may be too large to send.
                return row && key === 'pins' ? { value: mergePins(row.value, []), ts: stamp(row.ts) } : row;
            },
            save: function (row) { storage.setItem('pdf2html-' + key + ':' + hash, JSON.stringify(row)); },
        };
    }
    function saved(key) { try { return codecs[key].load(); } catch (_) { return null; } }
    // Another tab may have written since this one read: fold its copy in, so
    // that what it could not send yet is not overwritten.
    function save(key) {
        var row = memory[key], other = saved(key);
        if (other) row = newer(key, row, other);
        try { codecs[key].save(row); } catch (_) { /* storage full or blocked: the daemon still gets it */ }
    }
    function newer(key, row, other) {
        return mergers[key] ? mergers[key](row, other) : other.ts > row.ts ? other : row;
    }
    if (hash) {
        Object.keys(codecs).forEach(function (key) {
            var row = saved(key);
            if (row) memory[key] = row;
        });
    }

    // ----------------------------------------------------------------- merge
    function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
    // Per-letter last writer wins; a tie keeps `a`.
    function mergeMarks(a, b) {
        var out = {}, l;
        for (l in a) out[l] = a[l];
        for (l in b) if (b[l] && (!out[l] || stamp(b[l].ts) > stamp(out[l].ts))) out[l] = b[l];
        return out;
    }
    // A pin is known by its id (one from before ids, by its ts). One that was
    // removed stays behind as {removed: id, ts: when}, so that no older copy
    // brings it back. The pins of `a` keep their numbers; a pin only `b` has
    // takes the lowest free one when its own is taken (two tabs can both drop
    // "pin 1").
    function inOrder(name) {
        return function (p, q) {
            var a = String(p[name] || p.ts), b = String(q[name] || q.ts);
            return p.ts - q.ts || (a < b ? -1 : a > b ? 1 : 0);
        };
    }
    function mergePins(a, b) {
        var entries = (Array.isArray(a) ? a : []).concat(Array.isArray(b) ? b : []);
        var removed = new Map(), known = new Set(), taken = new Set(), pins = [];
        entries.forEach(function (p) {
            if (p && p.removed && Number.isFinite(p.ts) && !(removed.has(p.removed) && removed.get(p.removed).ts <= p.ts)) removed.set(p.removed, p);
        });
        function add(p) {
            if (!p || p.removed || !Number.isFinite(p.ts) || !(p.number >= 1)) return;
            var id = p.id || p.ts;
            if (removed.has(id) || known.has(id)) return;
            var number = p.number;
            if (taken.has(number)) for (number = 1; taken.has(number);) number++;
            known.add(id); taken.add(number);
            // Pins from before the limit could carry a paragraph as their section.
            var title = shortLabel(String(p.title || '')), section = shortLabel(String(p.section || ''));
            var changed = number !== p.number || title !== (p.title || '') || section !== (p.section || '');
            pins.push(changed ? Object.assign({}, p, { number: number, title: title, section: section }) : p);
        }
        entries.forEach(add);
        return pins.sort(inOrder('id')).concat(Array.from(removed.values()).sort(inOrder('removed')).slice(-REMOVED_PINS));
    }
    // What a pin keeps of a title or section. Whole characters: half an emoji
    // is not valid text. As PIN_LABEL in daemon/state.py.
    function shortLabel(text) { return text.length > 160 ? Array.from(text).slice(0, 160).join('') : text; }
    // Two rows of the same key → one, `a` leading.
    var mergers = {
        marks: function (a, b) {
            var value = mergeMarks(a.value || {}, b.value || {});
            return { value: value, ts: Math.max(stamp(a.ts), marksTs(value)) };
        },
        pins: function (a, b) {
            return { value: mergePins(a.value, b.value), ts: Math.max(stamp(a.ts), stamp(b.ts)) };
        },
    };
    function emit(key) {
        var value = memory[key] ? memory[key].value : null;
        (listeners[key] || []).forEach(function (fn) { try { fn(value); } catch (error) { console.error(error); } });
    }
    // Fold a daemon row into the local copy. Returns whether the daemon is
    // missing something the browser has (so a PUT is owed).
    function absorb(key, remote) {
        var local = memory[key];
        if (!remote) return !!local;
        if (key === 'position') {
            var saved = position(remote.value);
            if (!saved) return !!local;
            remote = { value: saved, ts: stamp(remote.ts) };
        }
        if (mergers[key]) {
            memory[key] = mergers[key](remote, local || { value: null, ts: 0 });
            if (!local || !same(local.value, memory[key].value)) { save(key); emit(key); }
            return !same(remote.value, memory[key].value);
        }
        if (local && local.ts > remote.ts) return true;
        // On a tie (e.g. two origins' legacy zoom, both ts 0) the daemon wins.
        var differs = !local || !same(local.value, remote.value);
        memory[key] = { value: remote.value, ts: remote.ts };
        save(key);
        if (differs) emit(key);
        return false;
    }

    // ------------------------------------------------------------------ sync
    function stateUrl(key) { return '/entry/' + hash + '/state' + (key ? '/' + key : ''); }
    // Resolves when the daemon has answered; rejects when it could not be asked.
    function send(key, keepalive) {
        var row = memory[key];
        delete dirty[key];
        return fetch(stateUrl(key), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value: row.value, ts: row.ts }),
            keepalive: !!keepalive,
        }).then(function (r) {
            if (r.ok) { failures = 0; return keepalive ? null : r.json(); }
            if (r.status >= 500) throw new Error('state save failed: ' + r.status);
            // Refused: sending the same again would not help. It stays in
            // this browser.
            console.error('the PDF service refused to save ' + key + ' (' + r.status + ')');
            if (core.notify) core.notify('Could not save the ' + key, { error: true });
            return null;
        }).then(function (stored) {
            // The daemon may hold a newer or merged copy; adopt it unless a
            // newer local write is already queued.
            if (stored && !dirty[key]) absorb(key, stored);
        });
    }
    function put(key, keepalive) {
        if (!memory[key]) return;
        send(key, keepalive).catch(function () { dirty[key] = true; retry(); });
    }
    // Take over what another tab wrote here and has not sent yet.
    function adopt(key) {
        var row = memory[key], other = saved(key);
        if (!other) return;
        memory[key] = row ? newer(key, row, other) : other;
        if (!row || !same(row.value, memory[key].value)) emit(key);
    }
    // Before the daemon copies this document's state to a new version of the
    // file. The times stay those of the edits, so a newer one from another tab wins.
    function sync() {
        return ready.then(connect).then(function () {
            if (!available) return null;
            Object.keys(codecs).forEach(adopt);
            return Promise.all(Object.keys(memory).map(function (key) {
                return send(key, false).catch(function (error) { dirty[key] = true; throw error; });
            }));
        });
    }
    function flush(keepalive) {
        if (putTimer) { clearTimeout(putTimer); putTimer = null; }
        if (available === null) { connect().catch(function () {}); return; }
        if (available === false) return;
        Object.keys(dirty).forEach(function (key) { put(key, keepalive); });
    }
    function schedule() {
        if (available === false) return;
        if (putTimer) clearTimeout(putTimer);
        putTimer = setTimeout(function () { putTimer = null; flush(false); }, PUT_DELAY);
    }
    // Back on screen: what a hidden tab could not send, or never asked for.
    function resume() {
        if (available === null || Object.keys(dirty).length) schedule();
    }
    // The daemon did not answer: try again, less and less often.
    function retry() {
        if (putTimer || hiding) return;
        var delay = RETRY_DELAYS[Math.min(failures++, RETRY_DELAYS.length - 1)];
        putTimer = setTimeout(function () { putTimer = null; flush(false); }, delay);
    }

    function answer(r) {
        if (!r.ok) throw new Error('the PDF service answered ' + r.status);
        return r.json();
    }
    function hasRoutes() {
        return fetch('/openapi.json', { cache: 'no-store' })
            .then(answer)
            .then(function (spec) {
                var paths = spec && spec.paths ? Object.keys(spec.paths) : [];
                return paths.some(function (p) { return ROUTE_RE.test(p); });
            });
    }
    function load() {
        if (!hash) { available = false; return Promise.resolve(); }
        // The in-place shell carries the same state used to pick its raster.
        // Reconcile before the first layout, keeping newer local changes.
        if (core.initial && typeof core.initial === 'object') {
            merge(core.initial);
            return Promise.resolve();
        }
        return hasRoutes().then(function (ok) {
            if (!ok) return null;
            return fetch(stateUrl(), { cache: 'no-store' }).then(answer);
        }).then(merge);
    }
    // Resolves once it is known whether the daemon keeps state; rejects, and
    // tries again later, when it did not answer.
    function connect() {
        if (available !== null) return Promise.resolve();
        if (!connecting) {
            connecting = load().then(function () { failures = 0; }).finally(function () { connecting = null; });
            connecting.catch(retry);
        }
        return connecting;
    }
    function merge(remote) {
        if (!remote || typeof remote !== 'object') { available = false; dirty = {}; return; }
        available = true;
        Object.keys(codecs).forEach(function (key) {
            if (absorb(key, remote[key] || null)) dirty[key] = true;
        });
        flush(hiding);
    }

    var ready = new Promise(function (resolve) {
        // A hung daemon must not hold up writers that wait on `ready`; a late
        // answer still merges, and listeners decide whether to apply it.
        setTimeout(resolve, READY_TIMEOUT);
        connect().then(resolve, resolve);
    });

    // While the page is hiding, writes go out at once with keepalive, so a
    // final write from another pagehide listener is not lost whichever
    // listener runs first.
    if (hash) {
        window.addEventListener('pagehide', function () { hiding = true; flush(true); });
        window.addEventListener('pageshow', function () { hiding = false; resume(); });
        window.document.addEventListener('visibilitychange', function () {
            hiding = window.document.visibilityState === 'hidden';
            if (hiding) flush(true);
            else resume();
        });
    }

    // ------------------------------------------------------------------- API
    function get(key) { return memory[key] ? memory[key].value : null; }
    function set(key, value) {
        if (!hash || !codecs[key]) return;
        var now = Date.now();
        var row = { value: value, ts: key === 'marks' ? Math.max(now, marksTs(value)) : now };
        memory[key] = row;
        save(key);
        if (available === false) return;
        dirty[key] = true;
        // Position already waited for navigation's scroll debounce. Send
        // it now so a quick reopen can prefetch the right page. Keep other
        // writes batched and retain the page-hide safeguard.
        if (hiding) flush(true);
        else if (key === 'position' && available === true) put(key, false);
        else schedule();
    }
    function onChange(key, fn) { (listeners[key] = listeners[key] || []).push(fn); }

    return { get: get, set: set, onChange: onChange, ready: ready, answered: function () { return available !== null; }, sync: sync, hasHash: function () { return !!hash; },
        validPosition: position, shortLabel: shortLabel };
}
