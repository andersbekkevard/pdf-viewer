'use strict';
// The `:` palette, the motions with a number, Settings, the cheatsheet and
// what the library commands do.
const assert = require('node:assert/strict');
const { HASH, openOverlay, runOverlayTests } = require('../lib/overlay-page.cjs');

const tests = [];
const test = (name, run) => tests.push([name, run]);

test('a number before a capital motion counts', async (page, origin) => {
    const w = await openOverlay(page, origin, { outline: Array.from({ length: 14 }, (_, i) => ['Chapter ' + (i + 1), 1 + 3 * i]) });
    await w.palette('31', 'Enter');
    await w.becomes(w.at, 31);
    await w.press('3', 'Shift+C');
    await w.becomes(w.at, 22);
    await w.press('1', '0', 'Shift+E');
    await w.becomes(w.at, 12);
});

test(':clear, :jump and :mark with something else than a letter change nothing', async (page, origin) => {
    const w = await openOverlay(page, origin);
    for (const [number, letter] of [['2', 'a'], ['5', 'b']]) { await w.palette(number, 'Enter'); await w.palette('mark ' + letter, 'Enter'); }
    const marks = () => page.evaluate((hash) => localStorage.getItem('pdf2html-marks:' + hash), HASH);
    const before = await marks();
    await w.palette('9', 'Enter');
    for (const [command, says] of [['clear 1', 'No such mark'], ['jump 5', 'No such mark'], ['mark 5', 'A mark is a letter a–z'],
        ['clear all', 'No such mark'], ['jump back', 'No such mark'], ['mark apple', 'A mark is a letter a–z']]) {
        await w.palette(command, 'Enter');
        await w.becomes(w.toast, says);
    }
    assert.equal(await marks(), before);
    assert.equal(await w.at(), 9);
});

test('a :chapter row goes to its own page when titles repeat', async (page, origin) => {
    const w = await openOverlay(page, origin, { outline: [['Exercises', 3], ['Two', 5], ['Exercises', 9], ['Exercises', 20]] });
    await w.palette('chapter exer');
    await page.locator('.pdf2html-palette-match', { hasText: 'p. 9' }).click();
    await w.becomes(w.at, 9);
    await w.palette('chapter exer', 'Tab', 'Enter');
    await w.becomes(w.at, 3);
});

const row = (n, more = {}) => ({ hash: 'abcdef0' + n, href: '/r/abcdef0' + n + '/x', name: 'paper', title: 'Paper ' + n, source_ref: '/docs/' + n + '/paper.pdf', count: 1, ...more });
test('an :open row opens its own document when names repeat', async (page, origin) => {
    const w = await openOverlay(page, origin, { library: [row(1), row(2)] });
    await page.route('**/r/abcdef*/x', (route) => route.fulfill({ contentType: 'text/html', body: 'another document' }));
    await w.palette('open paper');
    // The best match is the last row.
    await page.locator('.pdf2html-palette-match').first().click();
    await page.waitForURL('**/r/abcdef*/x');
    assert.equal(new URL(page.url()).pathname, '/r/abcdef02/x');
});

test(':d and Enter again and again does not delete the document', async (page, origin) => {
    const w = await openOverlay(page, origin);
    const deleted = [];
    await page.route('**/mapping/*', (route) => { deleted.push(route.request().method()); });
    await w.palette('d', 'Enter', 'Enter', 'Enter');
    await w.palette('delete ', 'Enter');
    await w.becomes(w.toast, 'To delete this PDF, type :delete confirm');
    await w.palette('9', 'Enter');
    for (const part of ['c', 'confir']) {
        await w.palette('delete ' + part, 'Enter');
        await w.becomes(w.toast, 'To delete this PDF, type :delete confirm');
        await w.palette('9', 'Enter');
    }
    assert.deepEqual(deleted, []);
    await w.palette('delete c', 'Tab');
    assert.equal(await page.inputValue('#pdf2html-palette-input'), 'delete confirm');
    await w.press('Escape');
    await w.palette('delete confirm', 'Enter');
    await w.becomes(() => deleted, ['DELETE']);
});

test('a document that could not be deleted stays on screen', async (page, origin) => {
    const w = await openOverlay(page, origin);
    for (const [status, body, says] of [[500, 'Internal Server Error', 'Could not delete: HTTP 500'], [404, '{"detail":"no cache entry"}', 'Could not delete: no cache entry']]) {
        await page.route('**/mapping/*', (route) => route.fulfill({ status, body }));
        await w.palette('delete confirm', 'Enter');
        await w.becomes(w.toast, says);
    }
    assert.equal(new URL(page.url()).pathname, `/r/${HASH}/made-up`);
});

test('find looks in the document only, not in the controls of the reader', async (page, origin) => {
    // The turned line has the browser's own find look for it.
    const w = await openOverlay(page, origin, { lines: { 2: [['Settings of the experiment', 300, 'transform:rotate(-90deg)']] } });
    await w.palette('8', 'Enter');
    await w.press('Meta+b');
    const from = await w.top();
    for (let i = 0; i < 2; i++) {
        await page.evaluate(() => document.getElementById('pdf2html-toast')?.classList.remove('shown'));
        await w.quick('k', 'zymurgy');
        await w.press('Enter');
        await w.becomes(w.toast, 'No “zymurgy” in this document');
        assert.equal(await w.shows('search'), false);
        assert.equal(await w.top(), from);
    }
    await w.quick('k', 'settings');
    await page.locator('.pdf2html-finder-row[data-kind=find]').click();
    await w.becomes(() => page.evaluate(() => { const box = document.querySelector('#pf2 .t').getBoundingClientRect(); return box.bottom > 0 && box.top < innerHeight; }), true);
});

test('Space after :pa takes the command that goes to a page', async (page, origin) => {
    const w = await openOverlay(page, origin);
    await w.palette('pa 4', 'Enter');
    await w.becomes(w.at, 4);
});

const quote = { lines: { 1: [['One line to quote', 100], ['Another line', 200]] } };
const select = (page, backwards) => page.evaluate((back) => {
    const text = document.querySelector('#pf1 .t').firstChild;
    getSelection().setBaseAndExtent(text, back ? 8 : 0, text, back ? 0 : 8);
}, backwards);
test('leaving the palette keeps the selected text', async (page, origin) => {
    const w = await openOverlay(page, origin, quote);
    for (const leave of ['Escape', ':', 'Meta+k']) {
        await select(page);
        await w.press(':');
        if (leave === ':') await page.evaluate(() => document.activeElement.blur());   // Escape as Vimium passes it on
        else await w.press(leave);
        if (leave === 'Meta+k') await w.press('Escape');
        await w.becomes(w.selected, 'One line', leave);
        assert.equal(await w.shows('palette'), false);
    }
    await w.press(':');
    await page.locator('#pf1 .t').nth(1).click();
    await w.becomes(() => w.shows('palette'), false);
    assert.equal(await w.selected(), '', 'a click in the page selects nothing');
});

test('text selected backwards is still selected backwards after a panel', async (page, origin) => {
    const w = await openOverlay(page, origin, quote);
    await select(page, true);
    await w.press('Meta+k', 'Escape');
    assert.deepEqual(await page.evaluate(() => [getSelection().anchorOffset, getSelection().focusOffset]), [8, 0]);
});

test('⌘S is the S of the keyboard layout', async (page, origin) => {
    await openOverlay(page, origin);
    const cdp = await page.context().newCDPSession(page);
    await page.evaluate(() => { window.taken = {}; window.addEventListener('keydown', (e) => setTimeout(() => { window.taken[e.key] = e.defaultPrevented; }), true); });
    // Colemak has R there, Dvorak has O; a Russian layout has no S at all.
    for (const key of ['r', 'o', 'ы', 's']) {
        for (const type of ['rawKeyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key, code: 'KeyS', modifiers: 4 });
        await page.waitForFunction((k) => k in window.taken, key);
        if (key === 'o') await page.keyboard.press('Escape');
    }
    const { r, 'ы': russian, s } = await page.evaluate(() => window.taken);
    assert.deepEqual({ r, russian, s }, { r: false, russian: true, s: true });
});

const place = (page, line) => page.evaluate((text) => {
    const box = Array.from(document.querySelectorAll('.t')).find((t) => t.textContent === text).getBoundingClientRect();
    return { top: box.top, bottom: box.bottom, bar: document.getElementById('pdf2html-search-line')?.getBoundingClientRect().top };
}, line);
const find = async (w, text) => { await w.quick('k', text); await w.press('Enter'); await w.becomes(() => w.shows('search'), true); await w.drawn(); };
test('a match is not left behind the find bar', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 3: [['zymurgy', 400]] } });
    for (const above of [30, 60, 90]) {
        await w.scroll(await w.top() + (await place(page, 'zymurgy')).bottom - (800 - above));
        await find(w, 'zymurgy');
        const { top, bottom, bar } = await place(page, 'zymurgy');
        assert.ok(top > 0 && bottom <= bar, `${above} px above the bottom: the match ends at ${bottom}, the bar starts at ${bar}`);
        await w.press('Escape');
    }
});

test('find stays with a match that is on screen', async (page, origin) => {
    const w = await openOverlay(page, origin, { lines: { 1: [['zymurgy first', 40], ['zymurgy second', 500]], 2: [['only here', 300]] } });
    await w.scroll(400);
    await find(w, 'zymurgy');
    assert.equal(await w.top(), 400);
    await w.press('Escape');
    // Nothing below: around the end to the start of the page.
    await w.scroll(900);
    await find(w, 'zymurgy');
    assert.ok((await place(page, 'zymurgy first')).top > 0);
});

test('only the main mouse button runs a row', async (page, origin) => {
    const w = await openOverlay(page, origin, { outline: [['Later', 9]] });
    for (const button of ['right', 'middle']) {
        await w.palette('chapter la');
        await page.locator('.pdf2html-palette-match').click({ button });
        assert.equal(await w.shows('palette'), true, button);
        await w.press('Escape');
        await w.quick('o');
        await page.locator('.pdf2html-finder-row').first().click({ button });
        assert.equal(await w.shows('finder'), true, button);
        await w.press('Escape');
    }
    assert.equal(await w.at(), 1);
});

test('Enter that ends an input method word does not run the command', async (page, origin) => {
    const w = await openOverlay(page, origin, { outline: [['日本', 9]] });
    const cdp = await page.context().newCDPSession(page);
    for (const [panel, start] of [['palette', () => w.palette('chapter ')], ['finder', () => w.quick('o')]]) {
        await start();
        await cdp.send('Input.imeSetComposition', { text: '日本', selectionStart: 2, selectionEnd: 2 });
        await w.press('Enter');
        assert.equal(await w.shows(panel), true, panel);
        await cdp.send('Input.insertText', { text: '日本' });
        await w.press('Enter');
        await w.becomes(w.at, 9);
        await w.palette('1', 'Enter');
    }
});

test('a panel stays open while its chord is held', async (page, origin) => {
    const w = await openOverlay(page, origin);
    for (const [key, panel] of [['k', 'finder'], ['o', 'finder'], ['p', 'finder'], [',', 'settings']]) {
        await page.keyboard.down('Meta');
        for (let i = 0; i < 2; i++) await page.keyboard.down(key);
        await page.keyboard.up(key);
        await page.keyboard.up('Meta');
        assert.equal(await w.shows(panel), true, key);
        await w.press('Escape');
    }
    for (let i = 0; i < 2; i++) await page.keyboard.down('?');
    await page.keyboard.up('?');
    assert.equal(await w.shows('cheatsheet'), true, '?');
});

test('a drag that ends outside the cheatsheet or Settings does not close it', async (page, origin) => {
    const w = await openOverlay(page, origin);
    for (const [key, panel, text] of [['?', 'cheatsheet', '.pdf2html-cheatsheet-head .title'], ['Meta+Comma', 'settings', 'h2']]) {
        await w.press(key);
        await page.locator(`#pdf2html-${panel} ${text}`).hover();
        await page.mouse.down();
        await page.mouse.move(5, 400);
        await page.mouse.up();
        assert.equal(await w.shows(panel), true, panel);
        await page.mouse.click(5, 400);
        assert.equal(await w.shows(panel), false, panel);
    }
});

test('page and chapter keys leave the document alone behind a dialog', async (page, origin) => {
    const w = await openOverlay(page, origin, { outline: [['One', 1], ['Two', 9]] });
    for (const [key, panel] of [['?', 'cheatsheet'], ['Meta+Comma', 'settings']]) {
        await w.press(key, 'e', 'c');
        await w.drawn();
        assert.equal(await w.at(), 1, panel);
        await w.press('Escape');
    }
    await w.press('e');
    await w.becomes(w.at, 2);
});

test('what is opened over Settings is seen, and Escape closes that first', async (page, origin) => {
    const w = await openOverlay(page, origin);
    for (const [key, panel, inside] of [['?', 'cheatsheet', '.title'], [':', 'palette', 'input'], ['/', 'search', 'input']]) {
        await w.press('Meta+Comma', key);
        assert.equal(await page.evaluate(([id, selector]) => {
            const node = document.querySelector(`#pdf2html-${id} ${selector}`), box = node.getBoundingClientRect();
            return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === node;
        }, [panel, inside]), true, panel);
        await w.press('Escape');
        assert.equal(await w.shows(panel), false, panel);
        await w.press('Escape');
        assert.equal(await w.shows('settings'), false);
    }
});

const dial = (page) => page.evaluate(() => { const input = document.querySelector('#pdf2html-settings input[type=range]'); return [Number(input.value), input.nextElementSibling.textContent]; });
test('open Settings follow the keys that change them', async (page, origin) => {
    const w = await openOverlay(page, origin, { prefs: { ['pdf2html-zoom:' + HASH]: '1' } });
    const state = (label) => page.locator('.pdf2html-settings-row', { hasText: label }).locator('.pdf2html-switch').getAttribute('aria-checked');
    await w.press('Meta+Comma');
    assert.deepEqual([await state('Dark pages'), await state('Always show page counter'), await dial(page)], ['false', 'false', [1, '1.0×']]);
    await w.press('Alt+KeyN', 'Meta+Shift+Period', 'Meta+Equal');
    await w.becomes(() => dial(page), [1.1, '1.1×']);
    assert.deepEqual([await state('Dark pages'), await state('Always show page counter')], ['true', 'true']);
});

test('the zoom slider starts from the zoom of the page', async (page, origin) => {
    const w = await openOverlay(page, origin, { width: 2400, height: 1350 });
    const small = async () => { await w.press('Meta+Comma'); return dial(page); };
    assert.ok(Math.abs((await small())[0] - 0.35) < 0.051);
    await page.locator('#pdf2html-settings input[type=range]').first().focus();
    await w.press('ArrowRight');
    assert.ok((await dial(page))[0] <= 0.5);
    // Its stops are whole tenths, so the page's true size is one of them.
    for (let i = 0; i < 6 && (await dial(page))[0] < 1; i++) await w.press('ArrowRight');
    assert.equal((await dial(page))[0], 1);
    await w.press('Escape');
    await w.palette('zoom 4', 'Enter');
    await w.press('Meta+Comma');
    await w.becomes(() => dial(page), [4, '4.0×']);
    await page.locator('#pdf2html-settings input[type=range]').first().focus();
    await w.press('ArrowLeft');
    await w.becomes(() => dial(page), [3.9, '3.9×']);
});

test('a library that did not answer is not an empty library', async (page, origin) => {
    let answers = 0;
    const library = (route) => answers++ ? route.fulfill({ json: [row(1)] }) : route.fulfill({ status: 500, json: {} });
    const w = await openOverlay(page, origin, { library, embedded: { sourceRef: 'https://example.org/a.pdf' } });
    await w.becomes(() => answers, 1);
    await w.palette('path', 'Enter');
    await w.becomes(w.toast, 'Copied https://example.org/a.pdf');
    await w.quick('p');
    await w.becomes(w.rows, ['Paper 1']);
});
test('⌘P says that the library could not be loaded', async (page, origin) => {
    const w = await openOverlay(page, origin, { library: (route) => route.fulfill({ status: 500, json: {} }) });
    await w.quick('p');
    await w.becomes(() => page.locator('.pdf2html-finder-list').innerText(), 'Could not load the documents. The PDF service did not answer.');
});

test(':open offers a document opened since in another tab', async (page, origin) => {
    const documents = [row(1, { name: 'old' })];
    const w = await openOverlay(page, origin, { library: (route) => route.fulfill({ json: documents }) });
    await w.palette('open old');
    await w.becomes(w.matches, ['old']);
    await w.press('Escape');
    documents.push(row(2, { name: 'brand new' }));
    await w.palette('open bra');
    await w.becomes(w.matches, ['brand new']);
    await w.press('Escape');
    await w.palette('open nothing like it', 'Enter');
    await w.becomes(w.toast, 'No document matches “nothing like it”');
});

test('a deleted local PDF opens at its own path, whatever is in its name', async (page, origin) => {
    const w = await openOverlay(page, origin, { embedded: {} });
    await page.route('**/mapping/*', (route) => route.fulfill({ json: { source_ref: '/docs/C# notes? 100%.pdf' } }));
    await w.palette('delete confirm', 'Enter');
    await w.becomes(() => page.evaluate(() => window.left), ['file:///docs/C%23%20notes%3F%20100%25.pdf']);
});

test('a renamed document keeps the query of its address', async (page, origin) => {
    const w = await openOverlay(page, origin, { address: `/r/${HASH}/made-up?_pdfvw=local` });
    await page.route('**/entry/*/name', (route) => route.fulfill({ json: { renamed: true, new_name: 'other', href: `/r/${HASH}/other` } }));
    await w.palette('rename other', 'Enter');
    await w.becomes(() => page.url(), `${origin}/r/${HASH}/other?_pdfvw=local`);
});

const styleOf = (page, selector, name) => page.evaluate(([where, property]) => getComputedStyle(document.querySelector(where))[property], [selector, name]);
test('dark pages are printed as they are in the PDF', async (page, origin) => {
    await openOverlay(page, origin, { prefs: { 'pdf2html-dark-pages': '1' } });
    assert.match(await styleOf(page, '.pf', 'filter'), /invert/);
    await page.emulateMedia({ media: 'print' });
    assert.equal(await styleOf(page, '.pf', 'filter'), 'none');
});

test('pages are printed in their place with the sidebar open', async (page, origin) => {
    const w = await openOverlay(page, origin);
    await w.press('Meta+b');
    await w.becomes(async () => await styleOf(page, '.pf', 'transform') !== 'none', true);
    await page.emulateMedia({ media: 'print' });
    assert.equal(await styleOf(page, '.pf', 'transform'), 'none');
});

test('dark pages have dark pictures in Pins', async (page, origin) => {
    const w = await openOverlay(page, origin, { prefs: { 'pdf2html-dark-pages': '1' } });
    await w.palette('pin', 'Enter');
    await w.palette('pins', 'Enter');
    assert.match(await styleOf(page, '.pdf2html-pin-jump img', 'filter'), /invert/);
});

test('the ages in the :open list', async (page, origin) => {
    const now = new Date(2026, 5, 10, 10, 0, 0);
    await page.clock.setFixedTime(now);
    const ages = [[30, 'now'], [3580, '59m'], [3600, '1h'], [85500, '23h'], [33 * 3600, '1d'], [35 * 3600, '2d'], [29 * 86400, '29d']];
    const w = await openOverlay(page, origin, { library: ages.map(([seconds], i) => row(i, { last_read: now / 1000 - seconds })) });
    await w.palette('open ');
    await w.becomes(() => page.locator('.pdf2html-palette-match .alias').allInnerTexts(), ages.map(([, text]) => '1x · ' + text).reverse());
});

runOverlayTests(tests);
