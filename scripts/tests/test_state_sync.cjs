'use strict';
// Nothing a reader saved may disappear: the real overlay-state.js and
// overlay-pins.js in several tabs of two browsers, against the real
// daemon/state.py, under random edits, delays, lost requests, reloads and
// closed tabs. When everything has settled, all copies agree, every pin that
// was dropped and not removed is there under a number of its own, and every
// mark, position and zoom is the last one written.
//
//   node scripts/tests/test_state_sync.cjs [--runs N] [--seed S]
//
// A failure prints its seed and the shortest history that still fails.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const REPO = path.resolve(__dirname, '../..');
const HASH = 'feedfacefeed';
const args = process.argv.slice(2);
const options = { '--runs': 150, '--seed': 1 };
for (let i = 0; i < args.length; i += 2) {
  const value = Number(args[i + 1]);
  if (!(args[i] in options) || !Number.isInteger(value) || value < 1) {
    console.error('usage: test_state_sync.cjs [--runs N] [--seed S], both from 1');
    process.exit(2);
  }
  options[args[i]] = value;
}

const source = (name) => fs.readFileSync(path.join(REPO, 'assets', name), 'utf8');
const asModule = (text) => import('data:text/javascript;base64,' + Buffer.from(text).toString('base64'));

function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The store, one request at a time.
function store() {
  const child = spawn('python3', [path.join(__dirname, 'state_server.py')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = [];
  readline.createInterface({ input: child.stdout }).on('line', (line) => waiting.shift()(JSON.parse(line)));
  child.on('exit', (code) => { if (waiting.length) throw new Error(`state_server.py ended (${code})`); });
  return {
    ask: (request) => new Promise((resolve) => { waiting.push(resolve); child.stdin.write(JSON.stringify(request) + '\n'); }),
    close: () => child.stdin.end(),
  };
}

const settle = async () => { for (let i = 0; i < 12; i++) await null; };

// One run: `history` is a list of [action, tab, x, y] with x, y in 0..1, so
// that a shorter list is again a valid history.
async function run(server, modules, history) {
  await server.ask({ reset: HASH });
  let now = 1_800_000_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  const browsers = [new Map(), new Map()];
  const pending = [];                   // requests on their way: {deliver, lose}
  const truth = { pins: new Map(), marks: {}, position: null, zoom: null };
  const tabs = [];

  function open(index) {
    const local = browsers[index % 2];
    const timers = new Map();
    const events = {};
    const tab = { closed: false, timers, events };
    const window = {
      addEventListener: (type, fn) => { (events[type] ||= []).push(fn); },
      getSelection: () => '',
      document: { visibilityState: 'visible', addEventListener() {} },
    };
    const documentModel = {
      totalPages: () => 500,
      viewAnchor: () => ({ page: { number: tab.page, querySelectorAll: () => [] }, x: 0, y: 0.25 }),
      pageNumber: (page) => page.number,
      container: () => ({ getBoundingClientRect: () => ({ top: 0, bottom: 1 }) }),
      page: () => null,
    };
    let nextTimer = 1;
    const scope = {
      setTimeout: (fn, delay) => { timers.set(nextTimer, { fn, at: now + delay }); return nextTimer++; },
      clearTimeout: (id) => timers.delete(id),
    };
    const fetch = (url, init = {}) => new Promise((resolve, reject) => {
      const body = init.body && JSON.parse(init.body);
      const answer = async () => {
        if (url === '/openapi.json') return { paths: { '/entry/{hash}/state': {} } };
        if (init.method === 'PUT') return server.ask({ put: [HASH, url.split('/').pop(), body.value, body.ts] });
        return server.ask({ get: HASH });
      };
      pending.push({
        // A request can reach the daemon although its answer never comes back.
        deliver: async (answered) => {
          const value = await answer();
          if (tab.closed) return;
          if (answered) resolve({ ok: true, json: async () => value }); else reject(new TypeError('network'));
          await settle();
        },
        lose: async () => { if (!tab.closed) { reject(new TypeError('network')); await settle(); } },
      });
    });
    tab.state = modules.state(scope).createDocumentState({
      entryHash: () => HASH, fetch, window,
      storage: { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, v) },
    });
    tab.pins = modules.pins.createPins({
      document: { documentElement: {} }, documentModel, documentState: tab.state, window,
      navigation: { chapter: () => null }, notify() {},
    });
    tabs[index] = tab;
  }

  const close = async (index, politely) => {
    const tab = tabs[index];
    if (politely) (tab.events.pagehide || []).forEach((fn) => fn());
    tab.closed = true;
    await settle();
    open(index);
  };
  const tick = async (ms) => {
    now += ms;
    for (const tab of tabs) {
      for (const [id, timer] of [...tab.timers]) if (timer.at <= now && tab.timers.delete(id)) timer.fn();
    }
    await settle();
  };
  const marksOf = (tab) => Object.assign({}, tab.state.get('marks') || {});
  const actions = {
    pin: (tab, x) => {
      tab.page = 1 + Math.floor(x * 400);
      const pin = tab.pins.drop();
      if (pin) truth.pins.set(pin.id, pin.page);
    },
    unpin: (tab, x) => {
      const list = tab.pins.list();
      if (!list.length) return;
      const pin = list[Math.floor(x * list.length)];
      tab.pins.remove(pin.number);
      truth.pins.delete(pin.id);
    },
    mark: (tab, x, y) => {
      const marks = marksOf(tab), letter = 'abc'[Math.floor(x * 3)];
      marks[letter] = truth.marks[letter] = { page: 1 + Math.floor(y * 400), label: '', ts: now };
      tab.state.set('marks', marks);
    },
    unmark: (tab, x) => {
      const marks = marksOf(tab), letter = 'abc'[Math.floor(x * 3)];
      marks[letter] = truth.marks[letter] = { deleted: true, ts: now };
      tab.state.set('marks', marks);
    },
    position: (tab, x) => { truth.position = { page: 1 + Math.floor(x * 400) }; tab.state.set('position', truth.position); },
    zoom: (tab, x) => { truth.zoom = (0.5 + x).toFixed(2); tab.state.set('zoom', truth.zoom); },
    reload: (_tab, _x, _y, index) => close(index, true),
    kill: (_tab, _x, _y, index) => close(index, false),
    wait: (_tab, x) => tick(Math.floor(x * 3000)),
    deliver: async (_tab, x, y) => { if (pending.length) await pending.splice(Math.floor(x * pending.length), 1)[0].deliver(y < 0.85); },
    lose: async (_tab, x) => { if (pending.length) await pending.splice(Math.floor(x * pending.length), 1)[0].lose(); },
  };

  try {
    [0, 1, 2].forEach(open);
    for (const [action, index, x, y] of history) {
      // Two tabs can drop a pin in the same millisecond.
      now += action === 'pin' && y < 0.4 ? 0 : 1 + Math.floor(y * 50);
      await actions[action](tabs[index], x, y, index);
      await settle();
    }
    // Quiet: every request arrives, and each tab is opened anew twice, so
    // that each browser hands over what only it still holds.
    const quiet = async () => {
      for (let i = 0; i < 4; i++) {
        while (pending.length) await pending.shift().deliver(true);
        await tick(5000);
      }
    };
    await quiet();
    for (let round = 0; round < 2; round++) for (const index of [0, 1, 2]) { await close(index, true); await quiet(); }

    const stored = await server.ask({ get: HASH });
    for (const [index, tab] of tabs.entries()) {
      const who = `tab ${index}`;
      const pins = tab.pins.list();
      assert.deepEqual(new Map(pins.map((p) => [p.id, p.page])), truth.pins, `${who}: pins`);
      assert.deepEqual(pins.map((p) => p.ts), pins.map((p) => p.ts).sort((a, b) => a - b), `${who}: in the order dropped`);
      assert.equal(new Set(pins.map((p) => p.number)).size, pins.length, `${who}: one number per pin`);
      assert.deepEqual(marksOf(tab), truth.marks, `${who}: marks`);
      assert.deepEqual(tab.state.get('position'), truth.position, `${who}: position`);
      assert.deepEqual(tab.state.get('zoom'), truth.zoom, `${who}: zoom`);
      for (const key of Object.keys(stored)) assert.deepEqual(tab.state.get(key), stored[key].value, `${who}: ${key} as stored`);
    }
    return null;
  } catch (error) {
    if (error.code !== 'ERR_ASSERTION') throw error;
    return error;
  } finally {
    Date.now = realNow;
  }
}

function history(seed) {
  const next = random(seed);
  const names = ['pin', 'pin', 'unpin', 'mark', 'unmark', 'position', 'zoom', 'reload', 'kill', 'wait', 'wait', 'deliver', 'deliver', 'deliver', 'lose'];
  return Array.from({ length: 4 + Math.floor(next() * 36) },
    () => [names[Math.floor(next() * names.length)], Math.floor(next() * 3), next(), next()]);
}

async function shorten(fails, steps) {
  for (let again = true; again;) {
    again = false;
    for (let i = steps.length - 1; i >= 0; i--) {
      const fewer = steps.slice(0, i).concat(steps.slice(i + 1));
      if (await fails(fewer)) { steps = fewer; again = true; }
    }
  }
  return steps;
}

async function main() {
  // The timers of a tab are its own: a closed tab's never fire.
  const text = source('overlay-state.js').replace('export function', 'return function');
  const dom = 'data:text/javascript;base64,' + Buffer.from(source('overlay-dom.js')).toString('base64');
  const modules = {
    state: (scope) => ({ createDocumentState: new Function('setTimeout', 'clearTimeout', text)(scope.setTimeout, scope.clearTimeout) }),
    pins: await asModule(source('overlay-pins.js').replace('./overlay-dom.js', dom)),
  };
  const server = store();
  const runs = options['--runs'], first = options['--seed'];
  try {
    for (let seed = first; seed < first + runs; seed++) {
      const steps = history(seed);
      const error = await run(server, modules, steps);
      if (!error) continue;
      const short = await shorten((fewer) => run(server, modules, fewer), steps);
      const last = await run(server, modules, short);
      console.error(`seed ${seed} fails: ${last.message}\n\nshortest history:\n${short.map((s) => `  ${s[0]} tab ${s[1]} ${s[2].toFixed(2)} ${s[3].toFixed(2)}`).join('\n')}`);
      process.exitCode = 1;
      return;
    }
    console.log(`OK ${runs} random histories, seeds ${first}-${first + runs - 1}`);
  } finally { server.close(); }
}

main().catch((error) => { console.error(error); process.exit(1); });
