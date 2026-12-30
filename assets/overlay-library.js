// Cached-document catalog and current-entry lifecycle.
import { daysSince } from './overlay-dom.js';

export function createLibrary(core) {
    var document = core.document;
    var location = core.location;
    var fetch = core.fetch;
    var history = core.history;
    var daemon = core.daemon;
    var entryHash = core.entryHash;
    var notify = core.notify || function () {};
    var completionLimit = 30;
    var currentHash = entryHash();
    var entries = null;          // null until the daemon has answered
    var failed = false;          // it did not, the last time

    // Rows of /library?view=finder (catalog.finder_entries): frecency order,
    // each document's saved page, and the previous document relative to this
    // one. Loaded at startup and refreshed whenever quick open opens, so the
    // previous document and positions follow reading in other tabs.
    var inflight = null;
    var listeners = [];
    function fetchRows() {
        if (inflight) return inflight;
        var url = '/library?view=finder' + (currentHash ? '&current=' + encodeURIComponent(currentHash) : '');
        failed = false;
        inflight = fetch(url, { cache: 'no-store' })
            .then(function (r) { return r.ok ? r.json() : null; })
            .catch(function () { return null; })
            .then(function (d) {
                inflight = null;
                failed = !Array.isArray(d);
                if (failed) { if (entries !== null) return entries; }
                else if (entries === null || JSON.stringify(d) !== JSON.stringify(entries)) entries = d;
                else return entries;
                listeners.forEach(function (fn) { try { fn(entries); } catch (error) { console.error(error); } });
                return entries;
            });
        return inflight;
    }
    function load() { if (entries === null) fetchRows(); }
    function refresh() { return fetchRows(); }
    function loaded() { return entries !== null; }
    function unanswered() { return failed && !loaded(); }
    function onChange(fn) { listeners.push(fn); }

    function recencyLabel(entry) {
        var n = entry && entry.rank != null ? entry.rank : (entry && entry.count);
        var last = entry && (entry.last_read || entry.last_seen);
        if (!last) return n ? n + 'x' : '';
        var ageSec = (Date.now() / 1000) - last;
        var ago;
        if (ageSec < 60) ago = 'now';
        else if (ageSec < 3600) ago = Math.floor(ageSec / 60) + 'm';
        else if (ageSec < 86400) ago = Math.floor(ageSec / 3600) + 'h';
        else ago = daysSince(last) + 'd';
        return n + 'x · ' + ago;
    }

    function normalize(s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
    function searchText(entry) {
        if (!entry) return '';
        if (entry.search_text) return normalize(entry.search_text);
        return normalize([entry.title, entry.name, entry.author, entry.file, entry.host, entry.source_ref]
            .filter(Boolean).join(' '));
    }
    function matches(entry, query) {
        var q = normalize(query);
        if (!q) return true;
        // A file name can hold å as an a and a ring: it is found by both, å and a.
        var text = searchText(entry);
        text += ' ' + text.normalize('NFC');
        return q.split(' ').every(function (token) { return text.includes(token) || text.includes(token.normalize('NFC')); });
    }
    function isCurrent(entry) { return !!(currentHash && entry && entry.hash === currentHash); }
    function complete(tail) {
        if (!entries) return [];
        var out = [];
        for (var i = 0; i < entries.length; i++) {
            if (isCurrent(entries[i]) || !matches(entries[i], tail)) continue;
            out.push(entries[i]);
            if (out.length >= completionLimit) break;
        }
        return out.reverse();
    }
    // The name may be of a document opened in another tab since the last look.
    function open(needle) {
        if (!needle) return;
        var pick = find(needle);
        if (pick) { openEntry(pick); return; }
        refresh().then(function () {
            pick = find(needle);
            if (pick) openEntry(pick);
            else notify(unanswered() ? 'Could not reach the PDF service' : 'No document matches “' + needle + '”', { error: true });
        });
    }
    function find(needle) {
        if (!entries) return null;
        var n = needle.toLowerCase().trim(), exact = null, sub = null;
        for (var i = 0; i < entries.length; i++) {
            if (isCurrent(entries[i])) continue;
            var name = (entries[i].name || '').toLowerCase();
            if (name === n) { exact = entries[i]; break; }
            if (!sub && name.indexOf(n) !== -1) sub = entries[i];
        }
        return exact || sub || complete(needle).slice(-1)[0];
    }
    function openEntry(entry) { if (entry && entry.href) daemon.open(entry.href); }
    function currentName() {
        var hash = entryHash();
        if (hash && entries) for (var i = 0; i < entries.length; i++) {
            if (entries[i].hash === hash) return String(entries[i].name || '');
        }
        return '';
    }
    function currentSourceRef() {
        var hash = entryHash();
        if (!hash) return '';
        if (!entries) return daemon?.sourceRef || '';
        for (var i = 0; i < entries.length; i++) if (entries[i].hash === hash) {
            return String(entries[i].source_ref || '');
        }
        return '';
    }
    // PUT a JSON body to a daemon entry route. Resolves with the parsed
    // response body, or null after logging the daemon's error detail.
    function putEntry(route, payload, label) {
        var hash = entryHash();
        if (!hash) return Promise.resolve(null);
        return fetch('/entry/' + encodeURIComponent(hash) + route, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        }).then(function (r) {
            return r.json().catch(function () { return null; }).then(function (body) {
                if (r.ok) return body || {};
                var detail = body && body.detail ? String(body.detail) : 'HTTP ' + r.status;
                console.warn('[' + label + ']', detail);
                notify('Could not ' + label + ': ' + detail, { error: true });
                return null;
            });
        }).catch(function (e) {
            console.warn('[' + label + '] failed:', e);
            notify('Could not ' + label + ': the daemon did not answer', { error: true });
            return null;
        });
    }
    function disableCurrent() {
        putEntry('/disabled', { disabled: true, current_url: location.href }, 'disable').then(function (info) {
            var target = info && (info.target_url || info.native_browser_url || info.native_url);
            if (!target) return;
            // The extension may navigate the tab itself; fall back if it hasn't.
            if (info.extension_navigation_queued) {
                setTimeout(function () { if (location.href !== target) daemon.leave(target); }, 3000);
                return;
            }
            daemon.leave(target);
        });
    }
    function renameCurrent(newName) {
        var name = String(newName || '').trim();
        if (!name) return;
        putEntry('/name', { name: name }, 'rename').then(function (info) {
            if (!info) return;
            notify(info.renamed === false ? 'Name unchanged' : 'Renamed to ' + (info.new_name || name));
            document.title = info.new_name || name;
            refresh();
            // The titled address is the daemon's; a PDF's own address stays.
            // The query says how the tab came here (`_pdfvw=local`), as in daemon/markup.py.
            if (info.href && !daemon.embedded) history.replaceState(null, '', info.href + location.search);
        });
    }
    function deleteCurrent() {
        var hash = entryHash(); if (!hash) return;
        fetch('/mapping/' + encodeURIComponent(hash), { method: 'DELETE' })
            .then(function (r) {
                if (r.ok) return r.json();
                return r.json().catch(function () { return null; }).then(function (body) {
                    notify('Could not delete: ' + (body && body.detail ? body.detail : 'HTTP ' + r.status), { error: true });
                    return null;
                });
            })
            .then(function (info) {
                if (!info) return;
                var src = info.source_ref;
                if (!src) { daemon.leave('about:blank'); return; }
                if (src.charAt(0) === '/') src = 'file://' + src.split('/').map(encodeURIComponent).join('/');
                daemon.leave(src);
            }).catch(function (e) {
                console.warn('[delete] failed:', e);
                notify('Could not delete: the daemon did not answer', { error: true });
            });
    }
    function all() { return entries || []; }

    return { load: load, refresh: refresh, loaded: loaded, unanswered: unanswered, onChange: onChange, all: all,
        recencyLabel: recencyLabel, searchText: searchText,
        isCurrent: isCurrent, complete: complete, open: open, openEntry: openEntry,
        currentName: currentName, currentSourceRef: currentSourceRef, disableCurrent: disableCurrent,
        renameCurrent: renameCurrent, deleteCurrent: deleteCurrent };
}
