'use strict';
// Files of assets/ in a headless browser, with a test's own answers instead
// of a daemon: for scripts/tests.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { REPO, browserPath, patient } = require('./scratch.cjs');

const TYPES = { '.css': 'text/css', '.js': 'text/javascript' };

// Runs [name, run] one after another as run(page, origin); a failure does not
// hide the next. answer(pathname) → {status, type, body}, or undefined for a
// file of assets/. Pages can come back from the back/forward cache.
async function runPageTests(tests, answer) {
    const server = http.createServer((request, response) => {
        const { pathname } = new URL(request.url, 'http://test');
        const given = answer(pathname);
        const file = path.join(REPO, 'assets', pathname.replace('/_assets/', ''));
        if (given || !fs.existsSync(file)) {
            response.writeHead(given ? given.status || 200 : 404, { 'Content-Type': given?.type || 'application/json' });
            return response.end(given?.body);
        }
        response.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'font/woff2', 'Cache-Control': 'no-cache' });
        response.end(fs.readFileSync(file));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const browser = await chromium.launch({ executablePath: browserPath(), ignoreDefaultArgs: ['--disable-back-forward-cache'] });
    try {
        for (const [name, run] of tests) {
            const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
            const page = await context.newPage();
            page.setDefaultTimeout(patient(10000));
            try {
                await run(page, 'http://127.0.0.1:' + server.address().port);
                console.log('PASS: ' + name);
            } catch (error) {
                process.exitCode = 1;
                console.error('FAIL: ' + name + '\n' + error.stack);
            }
            await context.close();
        }
    } finally {
        await browser.close();
        server.close();
    }
}

module.exports = { runPageTests };
