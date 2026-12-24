'use strict';
// The copy shipped with the shell is merged before the first layout. The
// ordinary /state endpoint remains the fallback for older extension builds.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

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
    console.log('PASS: embedded state, legacy copy, mark merge, immediate writes and validated two-axis positions');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
