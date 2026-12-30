'use strict';
// A name typed as it reads finds its document on the library page and with
// :open, however the file system or the daemon writes its letters.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.resolve(__dirname, '../..');
const source = (name) => fs.readFileSync(path.join(REPO, 'assets', name), 'utf8');

// The rows of the real catalog: names as macOS decomposes them, and others.
const NAMES = ['blåbær', 'résumé', 'bằng', '각', 'Straße', 'λόγος'];
const rows = JSON.parse(execFileSync('python3', ['-B', '-c', `
import json, pathlib, sys, tempfile, unicodedata
sys.path.insert(0, sys.argv[1])
from catalog import CacheCatalog
with tempfile.TemporaryDirectory() as temp:
    temp = pathlib.Path(temp)
    catalog = CacheCatalog(temp / "cache")
    for number, name in enumerate(json.loads(sys.argv[2])):
        file = temp / (unicodedata.normalize("NFD", name) + ".pdf")
        file.write_bytes(b"%PDF-1.4")
        catalog.register(f"feedface{number:04}", str(file), file.stem)
    print(json.dumps({"home": catalog.list_entries(), "finder": catalog.finder_entries({})}))
`, path.join(REPO, 'daemon'), JSON.stringify(NAMES)], { encoding: 'utf8' }));

async function main() {
    const element = () => ({ addEventListener() {}, focus() {}, dataset: {}, value: '', offsetHeight: 0 });
    const page = vm.createContext({
        document: { ...element(), getElementById: element, querySelector: element, documentElement: { style: { setProperty() {} } } },
        window: element(), addEventListener() {}, fetch: () => new Promise(() => {}),
    });
    vm.runInContext(source('home.js'), page);
    const asUrl = (text) => 'data:text/javascript;base64,' + Buffer.from(text).toString('base64');
    const { createLibrary } = await import(asUrl(source('overlay-library.js').replace('./overlay-dom.js', asUrl(source('overlay-dom.js')))));
    const opened = [];
    const library = createLibrary({
        entryHash: () => '', fetch: async () => Response.json(rows.finder), daemon: { open: (href) => opened.push(href) },
    });
    await library.refresh();

    for (const name of NAMES) {
        const hits = rows.home.filter((row) => page.matches({ ...row, _text: page.searchText(row) }, name));
        assert.deepEqual(hits.map((row) => row.name.normalize('NFC')), [name], `the library page finds ${name}`);
        library.open(name);
        assert.equal(opened.at(-1), hits[0].href, `:open finds ${name}`);
    }
    // Typed as far as the a of a decomposed å, with the letters apart, and as
    // far as a part of a letter that has a composed form of its own.
    for (const [typed, name] of [['bla', 'blåbær'], ['re', 'résumé'], ['blåbær'.normalize('NFD'), 'blåbær'],
        ['ba\u0306', 'bằng'], ['\u1100\u1161', '각']]) {
        const hits = rows.home.filter((row) => page.matches({ ...row, _text: page.searchText(row) }, typed));
        assert(hits.some((row) => row.name.normalize('NFC') === name), `the library page finds ${name} by ${typed}`);
        assert(library.complete(typed).some((row) => row.name.normalize('NFC') === name), `:open finds ${name} by ${typed}`);
    }
    // The library page also knows the letters that stand for ß and ς.
    for (const [typed, name] of [['strasse', 'Straße'], ['STRASSE', 'Straße'], ['λόγοσ', 'λόγος']]) {
        const hits = rows.home.filter((row) => page.matches({ ...row, _text: page.searchText(row) }, typed));
        assert.deepEqual(hits.map((row) => row.name.normalize('NFC')), [name], `the library page finds ${name} by ${typed}`);
    }
    console.log('PASS: names with letters outside ASCII are found as typed');
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
