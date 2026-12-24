// pdf_viewer bridge — the daemon, for a reader built at a PDF's own address.
//
// A page on another site may not call localhost (CORS, and Chrome's local
// network permission), and the daemon answers no cross-origin request on
// purpose: any site could otherwise read the library. This extension page
// can call it. The page script (page.js) embeds it as a hidden frame and
// talks to it over a MessagePort. Bodies cross as Blobs or transferred buffers.
//
// bridge.html is web-accessible, so any site can frame it. It therefore
// serves only the frame's own tab's page script: page.js registers a random
// token with the service worker over extension messaging, which no web page
// can send, and the first message here must carry that token.

const DAEMON = 'http://127.0.0.1:7435';

const inflight = new Map();
let preload = null;

// launchd starts the daemon again within seconds of an update or a crash. A
// request that finds nobody there waits for it, instead of leaving a page
// blank or giving the PDF to Chrome's own viewer.
const RESTART_MS = 12000;

async function reach(url, init = {}) {
    const end = Date.now() + RESTART_MS;
    for (;;) {
        try {
            return await fetch(url, init);
        } catch (error) {
            if (init.signal?.aborted || Date.now() > end) throw error;
            await new Promise((r) => setTimeout(r, 300));
        }
    }
}

function daemonUrl(path) {
    // Daemon paths only: never an absolute URL chosen by the caller.
    if (typeof path !== 'string' || path[0] !== '/' || path[1] === '/') throw new Error('not a daemon path');
    return DAEMON + path;
}

async function daemonFetch(msg, signal) {
    const init = msg.init || {};
    const resp = await reach(daemonUrl(msg.url), {
        method: init.method || 'GET',
        headers: init.headers || undefined,
        body: init.body == null ? undefined : init.body,
        cache: init.cache || 'default',
        signal,
    });
    const headers = {};
    for (const name of ['content-type', 'cache-control', 'etag']) {
        const value = resp.headers.get(name);
        if (value) headers[name] = value;
    }
    // Keep images as Blobs. Text ranges go straight across the message
    // port without first constructing and then rereading a browser Blob.
    if (/^\/r\/[a-f0-9]+\/text\/\d+\.json$/.test(msg.url)) {
        return { status: resp.status, statusText: resp.statusText, headers, body: await resp.arrayBuffer() };
    }
    return { status: resp.status, statusText: resp.statusText, headers, blob: await resp.blob() };
}

async function json(path, init) {
    const resp = await reach(daemonUrl(path), init);
    if (!resp.ok) throw new Error(`${path}: HTTP ${resp.status}`);
    return resp.json();
}

function prefetchRaster(link, requestedPage) {
    // The shell response supplies the same revision and width the overlay
    // will request. A different viewport, jump or zoom still fetches normally.
    const match = link.match(/^<(\/r\/[a-f0-9]+\/rev\/[\d-]+\/p\/(\d+)\/\d+\.png)>; rel=preload; as=image$/);
    if (!match || (requestedPage && Number(match[2]) !== requestedPage)) return;
    const controller = new AbortController();
    const url = match[1];
    const result = daemonFetch({ url }, controller.signal).catch(() => null);
    const entry = { url, result };
    preload = entry;
    // A width prediction may go unused. Keep only one temporary response.
    setTimeout(() => {
        if (preload === entry) preload = null;
        controller.abort();
    }, 3000);
}

async function fetchWithPreload(msg, signal) {
    if (preload && msg.url === preload.url && (!msg.init?.method || msg.init.method === 'GET')) {
        const { result } = preload;
        preload = null;
        const warmed = await result;
        if (!signal.aborted && warmed?.status === 200) return warmed;
    }
    return daemonFetch(msg, signal);
}

// Where the reader of this tab's URL is: {hash, reader, shell} or {native}.
async function locate(msg) {
    const answer = msg.answer || await json('/extension/locate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: msg.pageUrl }),
        cache: 'no-store',
    });
    let reader = answer.reader || null;
    let native = answer.native || null;
    if (!reader && answer.wait != null) {
        // Still fetching (a large or sign-in-gated PDF): wait for its target.
        for (;;) {
            let status;
            try {
                status = await json(`/extension/open/${answer.wait}?wait=20`, { cache: 'no-store' });
            } catch (_) {
                break;   // expired
            }
            if (status.state !== 'done') continue;
            if (/^\/r\//.test(status.target || '')) reader = status.target;
            else native = status.target || native;
            break;
        }
    }
    if (!reader) return { native };
    const headers = msg.viewport ? { 'X-Pdfv-Viewport': msg.viewport } : {};
    const resp = await reach(daemonUrl(reader), { headers, cache: 'no-store' });
    if (!resp.ok) throw new Error(`shell: HTTP ${resp.status}`);
    prefetchRaster(resp.headers.get('Link') || '', msg.requestedPage);
    const hash = (reader.match(/^\/r\/([a-f0-9]{6,32})\//) || [])[1];
    return { hash, reader, shell: await resp.text() };
}

async function uploadSource(msg) {
    try {
        if (msg.error) throw new Error(msg.error);
        return await uploadResponse(msg.openId, new Response(msg.body, {
            status: msg.status,
            headers: msg.headers,
        }), 5000);
    } catch (error) {
        await reportSourceError(msg.openId, error.message);
    }
}

async function handle(port, msg) {
    if (msg.op === 'abort') {
        const controller = inflight.get(msg.target);
        if (controller) controller.abort();
        return;
    }
    const controller = new AbortController();
    inflight.set(msg.id, controller);
    try {
        let result;
        if (msg.op === 'locate') result = await locate(msg);
        else if (msg.op === 'upload-source') result = await uploadSource(msg);
        else result = await fetchWithPreload(msg, controller.signal);
        port.postMessage({ id: msg.id, ok: true, result }, result?.body ? [result.body] : []);
    } catch (error) {
        port.postMessage({ id: msg.id, ok: false, error: String(error && error.message || error), aborted: controller.signal.aborted });
    } finally {
        inflight.delete(msg.id);
    }
}

let connected = false;
if (location.pathname === '/mime.html') receiveStream();
else window.addEventListener('message', async (event) => {
    if (connected || event.source !== window.parent) return;
    const data = event.data || {};
    const port = event.ports && event.ports[0];
    if (data.pdfv !== 'connect' || typeof data.token !== 'string' || !port) return;
    let valid = false;
    try {
        valid = await chrome.runtime.sendMessage({ type: 'pdfv-bridge-check', token: data.token });
    } catch (_) {
        valid = false;
    }
    if (valid !== true || connected) { port.postMessage({ refused: true }); return; }
    connected = true;
    port.onmessage = (e) => handle(port, e.data || {});
    port.postMessage({ ready: true });
});

// A requested section can arrive first in the original response. Keep
// the clone only until we have the page or finish the pending illustration.
function trackPrefix(response, capacity) {
    const reader = response.body.getReader();
    const bytes = new Uint8Array(capacity);
    const waiting = new Set();
    let offset = 0, failure;
    function stop() {
        reader.cancel().catch(() => {});
    }
    async function fill() {
        while (offset < capacity) {
            const { value, done } = await reader.read();
            if (done) throw new Error('short prefix');
            const part = value.subarray(0, capacity - offset);
            bytes.set(part, offset);
            offset += part.length;
            for (const goal of waiting) {
                if (offset < goal.limit) continue;
                waiting.delete(goal);
                goal.resolve();
            }
        }
    }
    fill().catch(error => {
        failure = error;
        for (const goal of waiting) goal.reject(error);
        waiting.clear();
    }).finally(stop);
    async function through(limit) {
        if (limit > capacity) throw new Error('prefix beyond buffer');
        if (offset >= limit) return;
        if (failure) throw failure;
        await new Promise((resolve, reject) => waiting.add({ limit, resolve, reject }));
    }
    async function section(start, length, fetchPart) {
        const end = start + length;
        // A short copy lets the browser release the prefix once the page
        // is ready. Only the actual sections are needed for verification.
        const take = () => ({ offset: start, bytes: bytes.slice(start, end) });
        if (end <= offset) return take();
        if (end > capacity) return fetchPart();
        const spare = new AbortController();
        try {
            return await Promise.race([through(end).then(take), fetchPart(spare.signal)]);
        } finally {
            spare.abort();
        }
    }
    return { through, section, stop, head: limit => bytes.subarray(0, Math.min(offset, limit)) };
}

// The worker already holds both ends of the gap. Feed it only the missing
// bytes from Chrome, in order. No further requests go to the paper's host.
async function finishFigure(attempt, { ticket, limit, offset }, preload) {
    if (!ticket || !Number.isSafeInteger(limit) || limit > 32 * sectionBytes
        || !Number.isSafeInteger(offset) || offset < 0 || offset >= limit) return;
    while (offset < limit && !attempt.complete) {
        const next = Math.min(limit, offset + 4 * sectionBytes);
        await attempt.prefix.through(next);
        if (attempt.complete) return;
        const bytes = attempt.prefix.head(next).subarray(offset);
        attempt.rendering = next === limit;
        const reply = await streamPost('/extension/figure', { url: attempt.url, ticket, offset },
            new Blob([bytes]), attempt.signal);
        if (next === limit) {
            if (reply.png) await attempt.offerFigure(preload, reply.png);
            return;
        }
        if (reply.offset !== next) return;
        offset = next;
    }
}

async function getTail(ticket, revision, meta, signal) {
    const { total, tailBytes } = revision;
    const offset = total - tailBytes;
    if (!ticket) return readSection(revision, meta, signal, offset, tailBytes);
    const message = { type: 'pdfv-tail', ticket };
    const cancel = () => chrome.runtime.sendMessage({ ...message, cancel: true }).catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    try {
        const part = await chrome.runtime.sendMessage(message);
        if (part?.url !== revision.url || part.total !== total || part.tailBytes !== tailBytes) {
            throw new Error('no matching revision');
        }
        const bytes = Uint8Array.fromBase64(part.data);
        if (bytes.length !== tailBytes) throw new Error('short tail');
        return { offset, bytes };
    } finally {
        signal.removeEventListener('abort', cancel);
    }
}

async function tryLanding(response, revision, meta, attempt, ticket) {
    const { total, tailBytes } = revision;
    const { signal } = attempt;
    const firstPage = meta.page <= 1;
    const tail = total - tailBytes;
    const large = total >= 8 * sectionBytes;
    const canExtend = !large && !firstPage && !revision.delayed;
    const capacity = large ? Math.min(total, (firstPage ? 32 : 8) * sectionBytes)
        : canExtend ? Math.min(tail, 6 * sectionBytes) : sectionBytes;
    const prefix = trackPrefix(response, capacity);
    attempt.prefix = prefix;
    if (revision.delayed) {
        // A MiB in 180 ms puts even the largest of these papers on track
        // to arrive whole in less than a second. Avoid the extra request.
        await new Promise(resolve => setTimeout(resolve, 180));
        if (signal.aborted || prefix.head(sectionBytes).length === sectionBytes) return;
    }
    const [, end] = await Promise.all([
        prefix.through((firstPage ? 32 : 128) * 1024), getTail(ticket, revision, meta, signal),
    ]);
    const parts = [end];
    const extra = [];
    let budget = 2 * sectionBytes, limit = sectionBytes;
    let cover;
    function sectionAt(offset, length) {
        return prefix.section(offset, length, spare =>
            readSection(revision, meta, spare ? AbortSignal.any([signal, spare]) : signal, offset, length));
    }
    for (;;) {
        // Many papers need only the header and a few initial objects.
        const head = prefix.head(cover?.offset ?? limit);
        const headBytes = head.length + (cover?.bytes.length ?? 0);
        const chunks = cover ? [head, cover.bytes] : [head];
        attempt.rendering = true;
        const answer = await streamPost('/extension/landing', { ...meta, total, headBytes, tailBytes, extra },
            new Blob([...chunks, ...parts.map(part => part.bytes)]), signal);
        attempt.rendering = false;
        if (answer.landing && answer.png && answer.shell) {
            if (cover) parts.push(cover); // Verify the joined bytes against the original too.
            return { answer, parts };
        }
        if (attempt.complete) return; // No more range requests after the download.
        // A gap in the page tree usually needs a few dictionaries. A page
        // stream can also need its illustrations. Never chase arbitrary
        // dependencies or keep asking for a section we already have.
        const { need } = answer;
        if (signal.aborted || !Number.isSafeInteger(need) || need < headBytes || need >= tail) return;
        if (need < sectionBytes) {
            await prefix.through(need < 128 * 1024 ? 128 * 1024 : sectionBytes);
            continue;
        }
        if (firstPage && Number.isSafeInteger(answer.outlineNeed)
                && answer.outlineNeed >= headBytes && answer.outlineNeed < sectionBytes) {
            // The next boundary is already arriving in the original.
            await prefix.through(sectionBytes);
            continue;
        }
        if (limit > sectionBytes) {
            // A second object may follow the image. One last try using
            // only the original stream, still inside the cover limit.
            if (!firstPage || limit >= 4 * sectionBytes || need >= 4 * sectionBytes) return;
            cover = null;
            limit = 4 * sectionBytes;
            await prefix.through(limit);
            continue;
        }
        if (!large) {
            // An image at the front can be followed by its length object.
            // On a jump, try once more from the incoming bytes, with room
            // for the adjacent objects. Never fetch this prefix again.
            if (!canExtend) return;
            limit = need + 128 * 1024;
            if (limit >= tail || limit > 6 * sectionBytes) return;
            await prefix.through(limit);
            continue;
        }
        // The next read often marks the end of a large cover illustration.
        // Include adjacent dictionaries without always waiting for 4 MiB.
        if (firstPage && !answer.directory && !answer.outline && need < 4 * sectionBytes
            && extra.length && extra.every(([base]) => base >= total - sectionBytes)) {
            const have = prefix.head(4 * sectionBytes).length;
            limit = Math.min(4 * sectionBytes, Math.max(have, need + 16 * 1024));
            // For a large gap, overlap its second half with the incoming
            // prefix. Leave the first MiB to the original and round down
            // so a partial block doesn't hold up both halves.
            if (extra.length === 1 && limit - have >= sectionBytes / 2) {
                const block = 128 * 1024;
                const split = Math.max(sectionBytes, Math.floor((limit + have) / (2 * block)) * block);
                const length = limit - split;
                if (length >= 256 * 1024 && length <= budget) {
                    cover = await sectionAt(split, length).catch(() => null);
                }
            }
            await prefix.through(cover?.offset ?? limit);
            continue;
        }
        if (extra.length >= (firstPage ? 2 : 3) || !budget) return;
        const section = arxivSection(revision, firstPage, extra, budget, answer);
        if (!section) return;
        const { offset, length } = section;
        parts.push(await sectionAt(offset, length));
        extra.push([offset, length]);
        budget -= length;
    }
}

async function matchesOriginal(body, total, sections) {
    if (body.size !== total) return false;
    for (const { offset, bytes } of sections) {
        const original = new Uint8Array(await body.slice(offset, offset + bytes.length).arrayBuffer());
        for (let i = 0; i < bytes.length; ++i) if (bytes[i] !== original[i]) return false;
    }
    return true;
}

async function streamPost(path, meta, body, signal, request = fetch) {
    const result = await request(daemonUrl(path), {
        method: 'POST', body, signal, cache: 'no-store',
        headers: { 'Content-Type': 'application/pdf', 'X-PDFV-Stream': encodeURIComponent(JSON.stringify(meta)) },
    });
    if (!result.ok) throw new Error('could not read stream');
    return result.json();
}

// Private Chrome PDF handler. The reader stays in the original top-level
// document where Vimium and native find can reach the text.
async function receiveStream() {
    const handler = chrome.mimeHandler;
    const max = 512 * 1024 * 1024;
    const pending = new AbortController();
    let offered, send;
    try {
        const info = await handler.getStreamInfo();
        const url = info.originalUrl.split('#')[0];
        if (info.embedded || !/^https?:\/\//.test(url) || url.includes('_pdfvw=passthrough')) {
            return handler.abortAndFallbackToNativeHandler();
        }
        send = (type, extra) => chrome.tabs.sendMessage(info.tabId, { type, url, ...extra }, { frameId: 0 });
        const headers = new Headers(info.responseHeaders);
        if (Number(headers.get('content-length')) > max) throw new Error('source too large');
        const starting = send('pdfv-stream-start');
        const [top, response] = await Promise.all([starting, fetch(info.streamUrl)]);
        // The page opened the stored reader and is removing this frame.
        if (top?.known) return response.body?.cancel();
        if (!top || !response.ok) throw new Error('no matching tab or stream');
        const page = Number(top.hash.match(/[#&]page=(\d+)/i)?.[1])
            || parseInt(top.hash.match(/^#pf([0-9a-f]+)$/i)?.[1] || '', 16) || 0;
        // Pass just the source, filename and cache validators. Cookies and
        // authorization headers stay in Chrome. The full response never
        // passes through extension message serialization.
        const meta = { url, page, viewport: top.viewport, disposition: headers.get('content-disposition'),
            etag: headers.get('etag') || top.etag, modified: headers.get('last-modified') };
        const paper = top.fresh && arxivRevision(meta, headers);
        const attempt = { signal: pending.signal, url };
        if (paper) {
            if (top.finishFigures && page <= 1 && paper.total >= 12 * sectionBytes && paper.total <= 64 * sectionBytes) {
                attempt.offerFigure = (preload, png) => send('pdfv-stream-artwork', { preload, png });
            }
            const revision = arxivTail(paper, page <= 1);
            const signal = pending.signal;
            const options = { ...meta, deferSizes: top.deferSizes, previewFigures: top.previewFigures,
                finishFigures: !!attempt.offerFigure,
                deferOutline: top.deferOutline && page <= 1 && revision.total >= 8 * sectionBytes };
            tryLanding(response.clone(), revision, options, attempt, top.ticket)
                .then(async landing => {
                    if (landing && !signal.aborted) {
                        offered = landing.parts;
                        const { figure, ...answer } = landing.answer;
                        await send('pdfv-stream-landing', { answer });
                        if (figure && attempt.offerFigure) await finishFigure(attempt, figure, answer.preload);
                    }
                }).catch(() => {
                    // The normal download still opens the document.
                }).finally(() => {
                    attempt.rendering = false;
                    attempt.prefix?.stop();
                    attempt.prefix = null;
                });
        }
        const body = await boundedBlob(response, headers);
        if (body.size > max) throw new Error('source too large');
        attempt.complete = true;
        // A pending page can still win while the daemon prepares the full
        // source's raster. Do not cancel it just because the shell is ready.
        const rendering = !!attempt.rendering;
        const upload = streamPost('/extension/stream', { ...meta, rendering }, body, undefined, reach);
        if (rendering) await upload;
        pending.abort();
        const check = !offered || matchesOriginal(body, paper.total, offered);
        const [answer, same] = await Promise.all([upload, check]);
        if (!answer.reader || !await send('pdfv-stream-reader', { answer, changed: !same })) throw new Error('not a reader');
    } catch (_) {
        pending.abort();
        if (offered) await send('pdfv-stream-failed').catch(() => {});
        await handler.abortAndFallbackToNativeHandler().catch(() => {});
    }

    function boundedBlob(response, headers) {
        const length = Number(headers.get('content-length'));
        if (length > 0 && length <= max && !headers.get('content-encoding')) return response.blob();
        let total = 0;
        const limited = response.body.pipeThrough(new TransformStream({
            transform(chunk, controller) {
                total += chunk.byteLength;
                if (total > max) throw new Error('source too large');
                controller.enqueue(chunk);
            },
        }));
        return new Response(limited).blob();
    }
}
