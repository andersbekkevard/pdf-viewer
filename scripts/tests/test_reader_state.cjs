'use strict';
// The copy shipped with the shell is merged before the first layout. The
// ordinary /state endpoint remains the fallback for older extension builds.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

// The daemon is down while the page opens and comes back later: what was
// saved meanwhile arrives, and so does what another tab left in storage.
async function recovers(createDocumentState) {
    const kept = new Map(), sent = [], later = globalThis.setTimeout, logged = console.error;
    globalThis.setTimeout = (fn, ms) => later(fn, ms / 1000);
    let down = true, status = 200;
    const window = Object.assign(new EventTarget(), { document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) });
    const state = createDocumentState({
        entryHash: () => 'feedfacefeed', window,
        storage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) },
        fetch: async (url, init) => {
            if (down) throw new TypeError('network');
            if (url === '/openapi.json') return Response.json({ paths: { '/entry/{hash_}/state': {} } });
            if (init.method !== 'PUT') return Response.json({});
            if (status !== 200) return new Response('', { status });
            sent.push([url.split('/').pop(), JSON.parse(init.body)]);
            return Response.json(JSON.parse(init.body));
        },
    });
    try {
        kept.set('pdf2html-pins:0123456789ab', JSON.stringify({ value: [{ number: 1, page: 1, section: '章'.repeat(6000), ts: 1 }], ts: 1 }));
        await hidesWhileAsking(createDocumentState, kept);
        await state.ready;
        state.set('zoom', '2');
        await new Promise((resolve) => later(resolve, 20));
        await assert.rejects(state.sync(), 'live reload must not go on without the save');
        down = false; status = 503;
        await assert.rejects(state.sync(), 'a server error is not an answer either');
        status = 200;
        await new Promise((resolve) => later(resolve, 500));
        assert.equal(sent.find(([key]) => key === 'zoom')?.[1].value, '2', 'sent by itself once the daemon is back');
        const pin = { id: 'other', number: 1, page: 4, title: '', section: '', ts: 5 };
        kept.set('pdf2html-pins:feedfacefeed', JSON.stringify({ value: [pin], ts: 5 }));
        let shown = null;
        state.onChange('pins', (value) => { shown = value; });
        await state.sync();
        assert.deepEqual(shown, [pin], 'and the sidebar hears of it');
        assert.deepEqual(sent.findLast(([key]) => key === 'pins')[1], { value: [pin], ts: 5 }, 'with the other tab\'s pin, at its own time');
        assert.equal(state.shortLabel('a'.repeat(159) + '😀b').isWellFormed(), true, 'a label ends with a whole character');
    } finally { globalThis.setTimeout = later; console.error = logged; }
}

// Hidden before the daemon has answered: the answer comes, and what was owed
// goes out in a request that outlives the page. One that never came is asked
// again when the tab is back.
async function hidesWhileAsking(createDocumentState, kept) {
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    const puts = [], asked = [];
    createDocumentState({
        entryHash: () => '0123456789ab', window: Object.assign(new EventTarget(), { document }),
        storage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) },
        fetch: (url, init) => {
            if (init.method === 'PUT') { puts.push(init); return Promise.resolve(Response.json(JSON.parse(init.body))); }
            return new Promise((resolve, reject) => asked.push({ url, resolve, reject }));
        },
    });
    const show = (visibilityState) => { document.visibilityState = visibilityState; document.dispatchEvent(new Event('visibilitychange')); };
    show('hidden');
    asked.shift().reject(new TypeError('network'));
    await turn();
    show('visible');
    for (const until = Date.now() + 10000; Date.now() < until && !asked.length;) await turn();
    assert.equal(asked.length, 1, 'asked again on return, without an edit');
    show('hidden');
    asked.shift().resolve(Response.json({ paths: { '/entry/{hash_}/state': {} } }));
    for (let i = 0; i < 50 && !asked.length; i++) await turn();
    asked.shift().resolve(Response.json({}));
    for (let i = 0; i < 50 && !puts.length; i++) await turn();
    assert.equal(puts[0].keepalive, true, 'a hidden page sends with keepalive');
    assert.ok(puts[0].body.length < 1000, 'an old pin is shortened before it is sent');
}

async function main() {
    const src = fs.readFileSync(path.resolve(__dirname, '../../assets/overlay-state.js'));
    const { createDocumentState } = await import('data:text/javascript;base64,' + src.toString('base64'));
    const remote = {
        position: { value: { page: 42 }, ts: 500 },
        marks: { value: { a: { page: 6, ts: 500 } }, ts: 500 },
        zoom: { value: '1.75', ts: 500 },
    };
    for (const initial of [remote, null]) {
        const calls = [];
        const local = new Map([
            ['pdf2html-zoom:feedface', '1.25'], ['pdf2html-zoom-ts:feedface', '100'],
            ['pdf2html-position:feedface', JSON.stringify({ page: 18, ts: 600 })],
            ['pdf2html-marks:feedface', JSON.stringify({ b: { page: 33, ts: 600 } })],
        ]);
        const state = createDocumentState({
            entryHash: () => 'feedface', initial,
            window: { addEventListener() {}, document: { addEventListener() {} } },
            storage: { getItem: k => local.get(k) ?? null, setItem: (k, v) => local.set(k, v) },
            fetch: async (url, init = {}) => {
                calls.push([init.method || 'GET', url]);
                const value = init.body ? JSON.parse(init.body)
                    : url === '/openapi.json' ? { paths: { '/entry/{hash}/state': {} } } : remote;
                return Response.json(value);
            },
        });
        assert.equal(state.get('zoom'), initial ? '1.75' : '1.25', 'initial zoom available synchronously');
        await state.ready;
        assert.deepEqual(state.get('position'), { page: 18 }, 'newer local position survives');
        assert.equal(state.get('zoom'), '1.75', 'newer daemon zoom wins');
        assert.deepEqual(Object.keys(state.get('marks')).sort(), ['a', 'b']);
        assert.equal(calls.filter(([method]) => method === 'GET').length, initial ? 0 : 2);
        assert.deepEqual(calls.filter(([m]) => m === 'PUT').map(([, url]) => url.split('/').pop()).sort(),
            ['marks', 'position'], 'only the merged values are sent back');
        state.set('position', { page: 25 });
        assert.deepEqual(calls.at(-1), ['PUT', '/entry/feedface/state/position']);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(state.get('position'), { page: 25 }, 'a late acknowledgement cannot roll back a jump');
    }
    const key = 'pdf2html-position:feedface';
    for (const [value, want] of [
        [{page:1,anchor:{page:1,x:.23,y:.44}}, true],
        [{page:8,anchor:{page:7,x:0,y:.98}}, true],
        [{page:7,anchor:{page:7,x:-.2,y:-.008}}, true],
        [{page:7,anchor:{page:0,x:0,y:.7}}, {page:7}],
        [{page:7,anchor:{page:8,x:0,y:.7}}, {page:7}],
        [{page:7,anchor:{page:7,x:'0',y:null}}, {page:7}],
        [{page:7,anchor:{page:7,x:.1,y:2}}, {page:7}],
        [{page:7.5},null], [{page:0},null], [{page:'bogus'},null],
    ]) {
        const expected = want === true ? value : want;
        const local = new Map();
        const options = {
            entryHash: () => 'feedface',
            window: { addEventListener() {}, document: { addEventListener() {} } },
            storage: { getItem:k=>local.get(k),setItem:(k,v)=>local.set(k,v) },
            fetch: async (url, init) => Response.json(JSON.parse(init.body)),
        };
        const state = createDocumentState({ ...options, initial:{position:{value,ts:850}} });
        await state.ready;
        assert.deepEqual(state.get('position'),expected);
        if (expected) assert.deepEqual(JSON.parse(local.get(key)), { ...expected,ts:850 });
        // Also cover a corrupt local copy with no daemon to repair it.
        local.set(key,JSON.stringify({ ...value,ts:850 }));
        const reopened = createDocumentState({ ...options, initial:{} });
        await reopened.ready;
        assert.deepEqual(reopened.get('position'),expected);
    }
    await recovers(createDocumentState);
    console.log('PASS: embedded state, legacy copy, mark merge, immediate writes and validated two-axis positions');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
