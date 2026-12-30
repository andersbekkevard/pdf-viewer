'use strict';
// A local file that was only touched keeps its tab; new bytes reload it once.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// `older`: at the PDF's own address, with an extension that has no reopen().
async function run(older) {
    const load = (name) => import('data:text/javascript;base64,'
        + fs.readFileSync(path.resolve(__dirname, '../../assets', name)).toString('base64') + (older ? '#older' : ''));
    globalThis.window = { location: new URL('file:///draft.pdf') };
    const { daemon, connect } = await load('overlay-daemon.js');
    const { createLiveReload } = await load('overlay-livereload.js');
    const later = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms) => later(fn, ms / 100);
    const file = { stamp: 'saved', hash: 'feedface' };
    const opened = [], checks = [], reopened = [];
    let reloads = 0, synced = 0;
    const window = Object.assign(new EventTarget(), {
        location: { href: 'file:///draft.pdf', reload() { reloads++; } },
    });
    connect({ query: new URLSearchParams({ local: '/draft.pdf', stamp: 'saved' }), location: window.location,
        ...(older ? {} : { reopen(_url, place) { reopened.push(place); } }) });
    createLiveReload({
        window, entryHash: () => 'feedface',
        prefs: { get: () => true, onChange() {} },
        documentState: { sync: async () => { synced++; } },
        daemon,
        place: () => 'here',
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
    assert.deepEqual([opened.length, reloads, synced], [1, older ? 1 : 0, 1], 'new bytes reload it once, after saving');
    assert.deepEqual(reopened, older ? [] : ['here'], 'at the place of this tab');
    window.dispatchEvent(new Event('pagehide'));
    globalThis.setTimeout = later;
}
async function main() {
    await run(false);
    await run(true);
    console.log('PASS: a touched local file keeps its tab, new bytes reload it once');
}
main().catch(e => { console.error(e); process.exit(1); });
