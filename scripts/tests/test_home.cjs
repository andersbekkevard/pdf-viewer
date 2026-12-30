'use strict';
// The library page (assets/home.*) in a headless browser, with its answers
// from this file instead of a daemon.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { REPO, browserPath, patient } = require('../lib/scratch.cjs');

const tests = [];
const test = (name, run) => tests.push([name, run]);
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };
const document = (i, more) => ({ hash: 'h' + i, name: `Document ${i}`, search_text: `document ${i}`, href: `/r/h${i}/`,
    source_ref: `/papers/${i}.pdf`, count: 1, last_seen: 1e9 - i, ...more });
const many = Array.from({ length: 60 }, (_, i) => document(i));

let library, page, origin;       // library: the rows, or a status to fail with
async function open(rows) {
    library = rows;
    await page.goto(origin + '/');
    await page.waitForFunction(() => document.querySelector('.row') || !document.getElementById('state').hidden);
}
const shown = () => page.locator('.row:not([hidden]) .name').allInnerTexts();

test('Back from a document keeps the place and the selected row', async () => {
    await open(many);
    await page.locator('#doc-40').scrollIntoViewIfNeeded();
    await page.locator('#doc-40').focus();
    const top = await page.evaluate(() => scrollY);
    assert.ok(top > 500);
    await page.evaluate(() => addEventListener('pageshow', (event) => { window.kept = event.persisted; }));
    const asked = page.waitForResponse('**/library');
    await page.locator('#doc-40').click();
    await page.waitForURL('**/r/h40/');
    library = [document(40, { count: 2 }), ...many.filter((row) => row.hash !== 'h40')];
    await page.goBack({ waitUntil: 'commit' });
    await asked;
    await page.waitForFunction(() => document.querySelector('.row .opens')?.textContent === 'opened 2×');
    assert.ok(await page.evaluate(() => window.kept), 'the page came back as it was left');
    assert.equal(await page.evaluate(() => scrollY), top);
    assert.equal(await page.locator('.row.selected .name').innerText(), 'Document 40');
});

test('a click on a row partly under the footer opens it', async () => {
    await open(many);
    const place = await page.evaluate(() => {
        const footer = document.querySelector('.foot').getBoundingClientRect().top;
        const row = [...document.querySelectorAll('.row')].find((each) => each.getBoundingClientRect().bottom > footer + 8);
        window.scrollBy(0, row.getBoundingClientRect().bottom - footer - 30);
        const text = row.querySelector('.name').getBoundingClientRect();
        return { x: text.left + 20, y: footer - 3, href: row.querySelector('.link').href };
    });
    await page.mouse.move(place.x, place.y);
    await page.mouse.down();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await page.mouse.up();
    await page.waitForURL(place.href, { timeout: patient(2000) });
});

test('Tab to a row under the footer brings it into view', async () => {
    await open(many);
    const under = await page.evaluate(() => {
        const footer = document.querySelector('.foot').getBoundingClientRect().top;
        const rows = [...document.querySelectorAll('.row')];
        const at = rows.findIndex((each) => each.getBoundingClientRect().bottom > footer);
        [...rows[at - 1].querySelectorAll('a, button')].at(-1).focus();
        return at;
    });
    await page.keyboard.press('Tab');
    assert.ok(await page.evaluate((at) => document.activeElement.closest('.row') === document.querySelectorAll('.row')[at]
        && document.activeElement.getBoundingClientRect().bottom <= document.querySelector('.foot').getBoundingClientRect().top, under));
});

test('typing after a failed load keeps the reason on screen', async () => {
    await open(500);
    const state = page.locator('#state');
    const reason = await state.innerText();
    assert.match(reason, /Could not load the library/);
    await page.locator('#q').fill('a');
    assert.equal(await state.innerText(), reason);
    await page.locator('#q').fill('/papers/new.pdf');
    assert.deepEqual([await shown(), await state.isVisible()], [['Open /papers/new.pdf in the reader'], false]);
});

test('the copy button gets its own label back after two clicks', async () => {
    await page.clock.install();
    await open([document(1)]);
    const copy = page.locator('.act').first();
    for (const wait of [300, 2000]) {
        await page.evaluate(() => { document.getElementById('status').textContent = ''; });
        await copy.click();
        await page.waitForFunction(() => document.getElementById('status').textContent);
        assert.notEqual(await copy.innerText(), 'Copy path');
        await page.clock.runFor(wait);
    }
    assert.equal(await copy.innerText(), 'Copy path');
});

test('the ages of the documents', async () => {
    const now = new Date(2026, 5, 10, 10, 0, 0);
    await page.clock.setFixedTime(now);
    const ages = [[30, 'just now'], [3580, '59 min ago'], [3600, '1 h ago'], [85500, '23 h ago'],
        [33 * 3600, 'yesterday'], [35 * 3600, '2 days ago'], [29 * 86400, '29 days ago']];
    await open(ages.map(([seconds], i) => document(i, { last_seen: now / 1000 - seconds, count: 0 })));
    assert.deepEqual(await page.locator('.meta').allInnerTexts(), ages.map(([, text]) => text));
});

async function main() {
    const server = http.createServer((request, response) => {
        const { pathname } = new URL(request.url, 'http://home');
        if (pathname === '/library') {
            response.writeHead(Array.isArray(library) ? 200 : library, { 'Content-Type': 'application/json' });
            return response.end(JSON.stringify(library));
        }
        if (pathname === '/healthz') return response.end('{}');
        if (pathname.startsWith('/r/')) {
            response.writeHead(200, { 'Content-Type': 'text/html' });
            return response.end('<link rel="icon" href="data:,">A document');
        }
        const file = path.join(REPO, 'assets', pathname === '/' ? 'home.html' : pathname.replace('/_assets/', ''));
        response.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'font/woff2', 'Cache-Control': 'no-cache' });
        response.end(fs.readFileSync(file));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ executablePath: browserPath(), ignoreDefaultArgs: ['--disable-back-forward-cache'] });
    try {
        page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
        page.setDefaultTimeout(patient(10000));
        for (const [name, run] of tests) {
            try { await run(); console.log('PASS: ' + name); } catch (error) { process.exitCode = 1; console.error('FAIL: ' + name + '\n' + error.stack); }
        }
    } finally {
        await browser.close();
        server.close();
    }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
