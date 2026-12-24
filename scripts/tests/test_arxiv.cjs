'use strict';

// Exercise the same classic script used by the worker and the MIME frame.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.resolve(__dirname, '../../extension/arxiv.js'), 'utf8');
const { arxivRevision, arxivTail, arxivSection } = vm.runInNewContext(
    source + '\n({ arxivRevision, arxivTail, arxivSection })');
const KiB = 1024, MiB = 1024 * KiB;
const url = 'https://arxiv.org/pdf/2307.12345';
const original = {
    url, disposition: 'inline; filename="2307.12345v3.pdf"',
    modified: 'Tue, 18 Feb 2025 12:00:00 GMT',
};
function revision(meta = {}, fields = {}) {
    return arxivRevision({ ...original, ...meta }, new Map(Object.entries({
        'content-length': String(20 * MiB), 'accept-ranges': 'bytes', ...fields,
    })));
}

for (const suffix of ['', '.pdf', 'v3', 'v3.pdf']) {
    assert.equal(revision({ url: url + suffix }).url, url + 'v3');
}
for (const value of [url + 'v2', url + '?key=a', url + '/more', url.replace('arxiv.org', 'example.org'),
    url.replace('https:', 'http:'), url.replace('12345', '12346')]) {
    assert.equal(revision({ url: value }), null);
}
assert.equal(revision({ disposition: 'attachment; filename="2307.12345v3.pdf"' }), null);
assert.equal(revision({ modified: '' }), null);
assert.equal(revision({}, { 'accept-ranges': 'none' }), null);
assert.equal(revision({}, { 'content-encoding': 'gzip' }), null);
for (const size of [2 * MiB, 512 * MiB + 1, NaN, 8 * MiB + 0.5]) {
    assert.equal(revision({}, { 'content-length': String(size) }), null);
}

const tail = (total, first = true) => arxivTail({ total }, first);
for (const total of [2 * MiB + 1, 4 * MiB - 1]) {
    const small = arxivTail(revision({}, { 'content-length': String(total) }), true);
    assert.equal(small.delayed, true);
    assert.equal(small.tailBytes, 384 * KiB);
}
assert(!tail(4 * MiB).delayed);
assert.equal(tail(5 * MiB + 360 * KiB).tailBytes, 360 * KiB);
assert.equal(tail(5 * MiB + 540 * KiB).tailBytes, 384 * KiB);
assert.equal(tail(8 * MiB - 1).tailBytes, 640 * KiB);
assert.equal(tail(8 * MiB).tailBytes, 128 * KiB);
assert.equal(tail(32 * MiB - 1).tailBytes, 128 * KiB);
assert.equal(tail(32 * MiB).tailBytes, 128 * KiB);
assert.equal(tail(512 * MiB).tailBytes, 128 * KiB);
assert.equal(tail(8 * MiB, false).tailBytes, 640 * KiB);
assert.equal(tail(8 * MiB + 400 * KiB, false).tailBytes, 384 * KiB);

const book = tail(20 * MiB);
// A cover's image can span several small object windows. Use a nearby
// outline boundary once, never for a jump or across an existing section.
const pageGap = { need: 6 * MiB, outlineNeed: 7 * MiB };
const span = arxivSection(book, true, [], 2 * MiB, pageGap);
assert.equal(span.offset, pageGap.need - 16 * KiB);
assert.equal(span.offset + span.length, pageGap.outlineNeed + 8 * KiB);
assert.equal(arxivSection(book, true, [], 40 * KiB, pageGap).length, 40 * KiB);
for (const hint of [undefined, null, '7340032', NaN, 0, 10 * MiB, book.total]) {
    assert.equal(arxivSection(book, true, [], 2 * MiB, { ...pageGap, outlineNeed: hint }).length, 96 * KiB);
}
const adjacent = arxivSection(book, true, [], 2 * MiB, { need: 6 * MiB, outlineNeed: 6 * MiB - 100 * KiB });
assert.equal(adjacent.offset, 6 * MiB - 116 * KiB);
assert.equal(adjacent.length, 224 * KiB);
const fonts = arxivSection(book, true, [], 2 * MiB, { need: 6 * MiB, outlineNeed: 4 * MiB });
assert.equal(fonts.offset, 6 * MiB - 16 * KiB);
assert.equal(fonts.length, 384 * KiB);
const near = arxivSection(book, true, [], 2 * MiB, { need: book.total - 227 * KiB });
assert.equal(near.offset, book.total - 320 * KiB);
assert.equal(near.offset + near.length, book.total - book.tailBytes);
assert.equal(arxivSection(book, true, [[6.5 * MiB, KiB]], 2 * MiB, pageGap).length, 384 * KiB);
assert.equal(arxivSection(book, false, [], 2 * MiB, pageGap).length, 1280 * KiB);
const directory = { need: book.total - 450 * KiB, directory: true };
const page = arxivSection(book, true, [], 2 * MiB, directory);
assert.equal(page.offset, directory.need - 16 * KiB);
assert.equal(page.length, 192 * KiB);
assert(page.offset + page.length < book.total - book.tailBytes);
assert.equal(arxivSection(book, true, [[page.offset, page.length]], MiB, directory), null);
assert.equal(arxivSection(book, true, [], 1024, directory), null);

// An initial dictionary can refer back to neighbouring font data.
// Cover those reads without crossing a range that already arrived.
const half = arxivSection(book, true, [], 2 * MiB, { need: book.total - 300 * KiB, directory: true });
assert.equal(half.offset, book.total - 512 * KiB);
assert.equal(half.offset + half.length, book.total - book.tailBytes);
const earlier = arxivSection(book, true, [[half.offset, half.length]], 2 * MiB - half.length,
    { need: book.total - 670 * KiB });
assert.deepEqual([earlier.offset, earlier.length], [book.total - 768 * KiB, 256 * KiB]);
const far = arxivSection(book, true, [], 2 * MiB, { need: book.total - 600 * KiB, directory: true });
assert.equal(far.offset, book.total - MiB);
assert.equal(far.offset + far.length, book.total - book.tailBytes);

// A direct jump can need the directory, an outline and a separate image.
const jump = tail(40 * MiB, false);
const entries = arxivSection(jump, false, [], 2 * MiB, { need: 5 * MiB, directory: true });
assert.equal(entries.offset, 5 * MiB - 32 * KiB);
assert.equal(entries.length, 320 * KiB);
const used = [[entries.offset, entries.length]];
const contents = arxivSection(jump, false, used, 2 * MiB - entries.length,
    { need: 15 * MiB + 500 * KiB, outline: true });
assert.equal(contents.offset, 15 * MiB);
assert.equal(contents.length, MiB);
used.push([contents.offset, contents.length]);
const remaining = MiB - entries.length;
const image = arxivSection(jump, false, used, remaining, { need: 24 * MiB });
assert.equal(image.length, remaining);
assert.equal(arxivSection(jump, false, used, 0, { need: 24 * MiB }), null);

// Check both sides of existing ranges and every boundary of the tail.
let cases = 0;
for (const first of [false, true]) {
    for (const total of [8 * MiB, 30 * MiB + 365 * KiB, 512 * MiB]) {
        const rev = tail(total, first);
        const end = total - rev.tailBytes;
        const base = total - 900 * KiB, size = 192 * KiB;
        const second = 3 * MiB;
        for (const prior of [[], [[base, size]], [[end - size, size]], [[base, size], [second, size]], [[second, size], [base, size]]]) {
            const budget = 2 * MiB - prior.length * size;
            for (const edge of [MiB, base, base + size, total - MiB, total - 640 * KiB,
                    total - 384 * KiB, total - 512 * KiB, total - 768 * KiB, end - size, end, second, second + size]) {
                for (const need of [edge - 1, edge, edge + 1]) {
                    for (const flags of [{}, { directory: true }, { outline: true },
                            { outlineNeed: need + MiB }, { outlineNeed: need - 1 }]) {
                        const part = arxivSection(rev, first, prior, budget, { need, ...flags });
                        if (need < MiB || need >= end || prior.some(([start, len]) => need >= start && need < start + len)) {
                            assert.equal(part, null);
                        } else {
                            assert(part && part.length > 0 && part.length <= budget);
                            const stop = part.offset + part.length;
                            assert(part.offset >= MiB && stop <= end && part.offset <= need && need < stop);
                            for (const [start, len] of prior) assert(stop <= start || part.offset >= start + len);
                        }
                        ++cases;
                    }
                }
            }
        }
    }
}
console.log('PASS pinned revisions and', cases, 'range boundary cases');
