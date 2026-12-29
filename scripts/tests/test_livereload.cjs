'use strict';
// A local file that was only touched keeps its tab; new bytes reload it once.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function main() {
    const src = fs.readFileSync(path.resolve(__dirname, '../../assets/overlay-livereload.js'));
    const { createLiveReload } = await import('data:text/javascript;base64,' + src.toString('base64'));
    const later = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms) => later(fn, ms / 100);
    const file = { stamp: 'saved', hash: 'feedface' };
    const opened = [], checks = [];
    let reloads = 0, synced = 0;
    const window = Object.assign(new EventTarget(), {
        location: { href: 'file:///draft.pdf', reload() { reloads++; } },
    });
    createLiveReload({
        window, entryHash: () => 'feedface',
        prefs: { get: () => true, onChange() {} },
        documentState: { sync: async () => { synced++; } },
        daemon: { embedded: true, query: new URLSearchParams({ local: '/draft.pdf', stamp: 'saved' }), location: window.location },
        fetch: async (url) => {
            const query = new URLSearchParams(url.split('?')[1]);
            if (url.startsWith('/read?')) { opened.push(url); return new Response('shell'); }
            checks.push(query.get('stamp'));
            // As daemon/main.py local_file_check answers.
            const same = query.get('stamp') === file.stamp || query.get('hash') === file.hash;
            return Response.json({ status: same ? 'unchanged' : 'changed', stamp: file.stamp });
        },
    });
    const settle = () => new Promise(resolve => later(resolve, 60));
    await settle();
    file.stamp = 'touched';
    await settle();
    assert.equal(checks.at(-1), 'touched', 'the tab follows the new stamp, so the file is read once');
    assert.deepEqual([opened.length, reloads], [0, 0], 'the same bytes never reload the tab');
    Object.assign(file, { stamp: 'rebuilt', hash: 'cafebabe' });
    await settle();
    assert.deepEqual([opened.length, reloads, synced], [1, 1, 1], 'new bytes reload it once, after saving');
    window.dispatchEvent(new Event('pagehide'));
    console.log('PASS: a touched local file keeps its tab, new bytes reload it once');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
