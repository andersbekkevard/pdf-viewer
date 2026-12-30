'use strict';
// scripts/drive.cjs as an agent runs it, on a two-page PDF.
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { REPO, scratchDir } = require('../lib/scratch.cjs');

const dir = scratchDir('drive-test');
const file = path.join(dir, 'two.pdf');
const page = (number) => {
    const text = `BT /F1 40 Tf 72 700 Td (Page ${number}) Tj ET`;
    return `${2 + 2 * number} 0 obj<</Length ${text.length}>>stream\n${text}\nendstream endobj\n`
        + `${3 + 2 * number} 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents ${2 + 2 * number} 0 R`
        + '/Resources<</Font<</F1 3 0 R>>>>>>endobj\n';
};
fs.writeFileSync(file, `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Count 2/Kids[5 0 R 7 0 R]>>endobj
3 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
${page(1)}${page(2)}trailer<</Root 1 0 R>>
%%EOF
`);

function drive(steps, env = {}) {
    return new Promise((resolve, reject) => execFile(process.execPath, [path.join(REPO, 'scripts/drive.cjs'), file, ...steps],
        { env: { ...process.env, ...env }, timeout: 120000 },
        (error, stdout, stderr) => (stdout ? resolve(JSON.parse(stdout)) : reject(error || Error(stderr)))));
}

// A daemon that takes a second for each page image, as a busy machine does.
function slowImages() {
    const uv = execFileSync('/bin/sh', ['-c', 'command -v uv'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(dir, 'uv'), `#!/bin/sh
for word; do shift; [ "$word" != main:app ] || word=slow:app; set -- "$@" "$word"; done
exec '${uv}' "$@"
`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'slow.py'), `
import asyncio
import main
async def app(scope, receive, send):
    if "/p/" in scope.get("path", ""):
        await asyncio.sleep(1)
    await main.app(scope, receive, send)
`);
    return { PATH: `${dir}:${process.env.PATH}`, PYTHONPATH: dir };
}

async function main() {
    {
        const shot = path.join(dir, 'zoomed.png');
        const report = await drive(['--type', ':zoom 2', '--shot', shot], slowImages());
        assert.deepEqual(report.errors, []);
        assert.notEqual(report.opened.zoom, 2);
        const [zoomed, pictured] = report.steps;
        assert.equal(zoomed.state.zoom, 2, 'the state after :zoom 2 is the one with the new size');
        assert.equal(pictured.sharp, true);
        assert.equal(pictured.state.zoom, 2, 'the picture is taken at the new size');
    }
    {
        const top = ['--eval', "document.getElementById('page-container').scrollTop"];
        const scroll = ['--eval', "document.getElementById('page-container').scrollBy(0, 90)"];
        const { steps, errors } = await drive([...scroll, '--type', ':1', ...top, ...scroll, '--page', '1', ...top,
            '--page', '2', ...top, ...scroll, '--page', '2', ...top]);
        assert.deepEqual(errors, []);
        const [byCounter, first, second, again] = steps.filter((step) => /scrollTop$/.test(step.eval)).map((step) => step.result);
        assert.equal(first, byCounter, '--page 1 goes back to the top of page 1, as :1 does');
        assert(second > first + 90, '--page 2 goes on');
        assert.equal(again, second, 'and again to its top after a scroll');
    }
    console.log('PASS drive');
}
main().then(() => 0, (error) => { console.error(error); return 1; })
    .then((status) => { fs.rmSync(dir, { recursive: true, force: true }); process.exit(status); });
