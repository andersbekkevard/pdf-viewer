// pdf_viewer page script — the reader at the PDF's own address.
//
// Runs at document_start in every top-level page and returns at once unless
// the page is a PDF this extension took over:
//
//   web    a marked HTML wrapper receives the original response through
//          the private extension handler. The legacy route marks a
//          rewritten text/plain document and looks up its reader.
//   file   either Chrome starts a PDF document or the service worker
//          confirms that the HTML wrapper belongs to a PDF response.
//
// It then replaces the page's root with the reader shell, fetched from the
// daemon through the bridge frame (bridge.js), connects the overlay's daemon
// transport (assets/overlay-daemon.js) and imports the overlay. The address
// bar keeps the PDF's URL. docs/in-place.md has the whole design.
//
// Vimium decides which keys it leaves to a page by the page's URL, so the
// address carries a `#page=<n>` fragment, the standard PDF page fragment kept
// at the page being read; docs/keybindings.md has the exclusion rule.
(async () => {
    'use strict';

    const VIEWER = 'http://localhost:7435';
    const PASSTHROUGH = '_pdfvw=passthrough';

    if (window.top !== window) return;

    // Anders Dark Mode owns Option+N in Chrome. On a reader it asks the service
    // worker, which asks here: the reader switches its own dark pages (overlay.js
    // listens for the event), since Dark Reader cannot darken the page images.
    // Registered first, so it answers at the daemon's address and in place.
    chrome.runtime.onMessage.addListener((message, _sender, respond) => {
        if (!message || (message.type !== 'pdfv-toggle-dark' && message.type !== 'pdfv-dark-state')) return false;
        if (!document.getElementById('page-container') || !document.body) {
            // Chrome's own viewer, for the toolbar button (background.js).
            respond({ reader: false, pdf: document.contentType === 'application/pdf' });
            return false;
        }
        if (message.type === 'pdfv-toggle-dark') document.dispatchEvent(new CustomEvent('pdf2html-toggle-dark'));
        respond({ reader: true, dark: document.body.classList.contains('pdf2html-dark-pages') });
        return false;
    });

    // On the daemon's own origin the reader needs nothing from this script.
    // Its localStorage holds the preferences set there so far: copy them
    // once, so readers at other addresses start with the same settings.
    if (location.origin === VIEWER) {
        seedPreferences();
        preferOwnAddress();
        return;
    }

    // After the extension was updated or reloaded this script is cut off: no
    // answer, save or image reaches it again. The page's next script is whole,
    // so load the document again once the reader looks at it.
    let reloading = false;
    function connected() {
        if (chrome.runtime?.id) return true;
        if (!reloading && document.visibilityState === 'visible') {
            reloading = true;
            // The new worker first needs a moment to install its rules.
            setTimeout(() => location.reload(), 1000);
        }
        return false;
    }

    const asset = name => chrome.runtime.getURL('assets/' + name);
    function loadModules() {
        return Promise.all([import(asset('overlay-daemon.js')), import(asset('overlay.js')),
            import(asset('overlay-dom.js')), import(asset('overlay-commands.js')),
            import(asset('overlay-quickopen.js')), import(asset('overlay-matcher.js'))]);
    }
    let stream = null, modules, known = null;
    if (!takenOver()) {
        if (document.contentType !== 'text/html' || location.search.includes(PASSTHROUGH)) return;
        if (location.protocol === 'file:') {
            // Chrome's generated PDF wrapper starts an entire guest process
            // as soon as its body parses. Stop that work on a local PDF
            // before the first await. The markup is only a scheduling hint:
            // always verify Chrome's actual response before using the reader.
            const wrapper = /\.pdf$/i.test(location.pathname) && !document.body
                && document.documentElement?.getAttribute('style') === 'height:100%;width:100%';
            const confirmed = chrome.runtime.sendMessage({ type: 'pdfv-response' }).catch(() => false);
            if (wrapper) {
                window.stop();
                modules = loadModules();
                modules.catch(() => {});
            }
            if (!await confirmed) {
                if (wrapper) {
                    // A worker that has only just started (Chrome opens its
                    // old tabs at once) has not seen the response. Once more.
                    if (performance.getEntriesByType('navigation')[0]?.type !== 'reload') {
                        location.reload();
                        return;
                    }
                    const native = new URL(location.href);
                    native.search += (native.search ? '&' : '?') + PASSTHROUGH;
                    location.replace(native.href);
                }
                return;
            }
        } else {
            if (!/^https?:$/.test(location.protocol)) return;
            const timing = performance.getEntriesByType('navigation')[0]?.serverTiming;
            if (!timing?.some(entry => entry.name === 'pdfv')) return;
            // A site can add its own Server-Timing header. Start imports
            // only on confirmation from the extension, and accept a
            // document only from our own private MIME frame.
            stream = await streamFromHandler();
            if (stream.known) {
                // The headers name the revision the daemon stores. Its reader
                // replaces this wrapper, private frame included, as for a file.
                known = stream.known;
                stream = null;
            }
        }
    }

    function pageNumber(hash) {
        return Number(hash.match(/[#&]page=(\d+)/i)?.[1])
            || parseInt(hash.match(/^#pf([0-9a-f]+)$/i)?.[1] || '', 16) || 0;
    }

    function streamFromHandler() {
        const fresh = performance.getEntriesByType('navigation')[0]?.type === 'navigate';
        const firstPage = pageNumber(location.hash) <= 1;
        const headers = chrome.runtime.sendMessage({ type: 'pdfv-response', fresh, firstPage,
            page: pageNumber(explicitHash()), viewport: window.innerWidth + 'x' + window.devicePixelRatio }).catch(() => false);
        return new Promise(resolve => {
            let deliver, finish, paint;
            const answer = new Promise(done => { deliver = done; });
            const finished = new Promise(done => { finish = done; });
            const artwork = new Promise(done => { paint = done; });
            finished.then(() => paint(null));
            let started = false, refreshing = false;
            const url = location.href.split('#')[0];
            headers.then(confirmed => {
                // Chrome reports both a cache-only hit and an HTTP 304 as
                // fromCache. Only the former has zero transferred bytes.
                // A normal reload revalidates as a navigation in this tab,
                // preserving credentials, redirects and attachment handling.
                const nav = performance.getEntriesByType('navigation')[0];
                const unchecked = confirmed?.cached && nav?.transferSize === 0 && nav.type !== 'reload';
                if (confirmed?.known) {
                    resolve({ known: { ...confirmed, unchecked } });
                    return;
                }
                if (unchecked) {
                    refreshing = true;
                    location.reload();
                    return;
                }
                if (confirmed) resolve({ answer, finished, artwork });
            });
            function receive(message, sender, reply) {
                if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('mime.html')
                    || message?.url !== url) return false;
                if (message.type === 'pdfv-stream-start' && !started) {
                    started = true;
                    headers.then(data => {
                        if (refreshing) return;
                        if (data?.known) return reply({ known: true });
                        resolve({ answer, finished, artwork });
                        const nav = performance.getEntriesByType('navigation')[0];
                        reply({ viewport: window.innerWidth + 'x' + window.devicePixelRatio,
                            hash: location.hash, etag: data?.etag, ticket: data?.ticket,
                            deferSizes: true, deferOutline: true, previewFigures: true,
                            finishFigures: !!Uint8Array.fromBase64,
                            fresh: !data?.cached && nav?.type === 'navigate' });
                    });
                    return true;
                } else if (message.type === 'pdfv-stream-landing' && started && message.answer?.landing) {
                    reply(true);
                    deliver(message.answer);
                } else if (message.type === 'pdfv-stream-artwork' && started && message.png) {
                    reply(true);
                    paint(message);
                } else if (message.type === 'pdfv-stream-reader' && started && message.answer?.reader) {
                    chrome.runtime.onMessage.removeListener(receive);
                    reply(true);
                    deliver(message.answer);
                    finish(message.changed ? null : message.answer);
                } else if (message.type === 'pdfv-stream-failed' && started) {
                    chrome.runtime.onMessage.removeListener(receive);
                    reply(true);
                    finish(null);
                }
                return false;
            }
            chrome.runtime.onMessage.addListener(receive);
        });
    }

    // Chrome answered from its cache without asking the site. Show the stored
    // copy and ask now: the reader is only right if the site still has it. A
    // new version, a sign-in page or an error is a reload, which revalidates
    // as an ordinary navigation. Out of reach, the stored copy stays.
    function checkSource(url, { etag, modified, size }) {
        const headers = {};
        if (etag) headers['If-None-Match'] = etag;
        if (modified) headers['If-Modified-Since'] = modified;
        const controller = new AbortController();
        // Once the tab is on its way elsewhere, a reload would call it back.
        let leaving = false;
        window.addEventListener('beforeunload', () => { leaving = true; }, { once: true });
        fetch(url, { mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
            headers, signal: controller.signal }).then(response => {
            const get = name => response.headers.get(name);
            const same = response.status === 304 || (response.status === 200 && (etag ? get('etag') === etag
                : get('last-modified') === modified && Number(get('content-length')) === size));
            controller.abort();
            if (same || leaving) return;
            // The page this address asked for may not be saved yet. Leave it
            // to the reload as a request, not as this tab's own position.
            reloading = true;
            if (requestedHash) history.replaceState({ ...history.state, pdfvFragment: null }, '');
            location.reload();
        }, () => {});
    }

    // A fragment written by this tab follows the visible page. On a reload
    // resume the passage. Opening the identical URL in a new tab is still an
    // explicit page request and must win over that document's saved state.
    function explicitHash() {
        return history.state?.pdfvFragment === location.hash ? '' : location.hash;
    }

    function takenOver() {
        if (location.search.includes(PASSTHROUGH)) return false;
        if (location.protocol === 'file:') return document.contentType === 'application/pdf';
        if (location.protocol !== 'http:' && location.protocol !== 'https:') return false;
        if (document.contentType !== 'text/plain') return false;
        const nav = performance.getEntriesByType('navigation')[0];
        return !!(nav && nav.serverTiming && nav.serverTiming.some((entry) => entry.name === 'pdfv'));
    }

    // A document opened at the daemon's address (the library, an old link, the
    // open script) moves to its own address when it has one. Hidden until the
    // service worker has decided, so nothing flashes; `_pdfvw=local` is how
    // the worker says "stay here" (the site cannot be reached, say).
    function preferOwnAddress() {
        const entry = location.pathname.match(/^\/r\/([a-f0-9]{6,32})\/[^/]*$/);
        if (!entry || /^(icon|ocr)$/.test(location.pathname.split('/').pop())) return;
        if (location.search.includes('_pdfvw=local')) return;
        const root = document.documentElement;
        const show = () => { if (root) root.style.removeProperty('visibility'); };
        if (root) root.style.setProperty('visibility', 'hidden');
        const page = pageNumber(location.hash);
        setTimeout(show, 1500);
        chrome.runtime.sendMessage({ type: 'pdfv-own-address', hash: entry[1], page })
            .then((moving) => { if (moving !== true) show(); }, show);
    }

    function seedPreferences() {
        chrome.storage.local.get('pdfv-seeded').then((got) => {
            if (got['pdfv-seeded']) return;
            const items = { 'pdfv-seeded': '1' };
            try {
                for (let i = 0; i < localStorage.length; i++) {
                    const key = localStorage.key(i);
                    if (key && key.startsWith('pdf2html-') && !key.includes(':')) items[key] = localStorage.getItem(key);
                }
            } catch (_) {
                return;
            }
            // Nothing set there yet: try again on a later visit.
            if (Object.keys(items).length > 1) chrome.storage.local.set(items);
        }).catch(() => {});
    }

    // ------------------------------------------------------------------
    // The page: an empty document at this URL, before anything paints.
    // ------------------------------------------------------------------

    const requestedHash = explicitHash();
    const keptPlace = location.hash && !requestedHash ? history.state.pdfvPlace : null;
    const pageUrl = location.href.split('#')[0];
    const requestedPage = pageNumber(requestedHash);
    // Read the viewport before attaching the opening message. Otherwise
    // reading innerWidth can force a layout of a document we discard.
    const viewport = window.innerWidth + 'x' + window.devicePixelRatio;
    // The legacy text wrapper must claim its own response before locate.
    // Use the PDF tab's first-party session when no MIME stream is available.
    const claim = !stream && !known && /^https?:/.test(pageUrl)
        ? chrome.runtime.sendMessage({ type: 'pdfv-browser-claim', url: pageUrl }).catch(() => null)
        : null;
    const locate = stream ? stream.answer : known ? Promise.resolve(known.known) : chrome.runtime.sendMessage({ type: 'pdfv-locate', url: pageUrl,
        page: requestedPage, viewport }).catch(() => null);
    // Stop the PDF download or native file viewer before starting imports.
    if (!stream && !modules) window.stop();
    if (known?.unchecked) checkSource(pageUrl, known);
    modules ||= loadModules();
    const storage = chrome.storage.local.get(null).catch(() => ({}));

    function fileName() {
        try {
            return decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '') || location.host;
        } catch (_) {
            return location.host;
        }
    }

    if (!stream) {
        const root = document.createElement('html');
        root.innerHTML = '<head><meta charset="utf-8"><title></title></head><body></body>';
        root.querySelector('title').textContent = fileName();
        for (const node of Array.from(document.childNodes)) {
            if (node.nodeType !== Node.DOCUMENT_TYPE_NODE) node.remove();
        }
        document.appendChild(root);
    }

    // One sheet lives outside both bodies. Chrome's private PDF handler
    // can keep receiving the stream underneath it. Never paint the OS
    // canvas between that handler, the document shell and the first page.
    const opening = document.createElement('div');
    opening.id = 'pdfv-opening';
    opening.setAttribute('role', 'status');
    // The first paint may precede overlay.css. Even then there must
    // be no flash of the browser canvas or unstyled status text.
    opening.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none;'
        + 'background:linear-gradient(var(--sheet,#282828),var(--sheet,#282828)) '
        + 'center top 13px / clamp(306px,85vw,816px) 100% no-repeat #282828';
    document.documentElement.appendChild(opening);
    storage.then(values => {
        const dark = values['pdf2html-dark-pages'] === '1';
        opening.style.setProperty('--sheet', dark ? '#1a1a1a' : 'white');
        opening.style.color = dark ? '#bdbdbd' : '#696969';
    });

    function finishOpening() {
        // Once the actual page geometry is in place only the quiet
        // status remains. Never fade, translate or cover the PDF pixels.
        opening.style.removeProperty('background');
        const timer = setTimeout(done, 8000);
        function done() {
            clearTimeout(timer);
            document.removeEventListener('pdf2html-raster-ready', done, true);
            document.removeEventListener('pdf2html-reading-preview', done, true);
            opening.remove();
        }
        document.addEventListener('pdf2html-raster-ready', done, true);
        document.addEventListener('pdf2html-reading-preview', done, true);
    }

    // The daemon keeps one position per document, the last one read in any
    // tab. A tab that is loaded again goes back to its own place, kept in its
    // history entry: that survives a restart of Chrome, and the site's other
    // pages cannot read it. At most one write in 600 ms, the first at once.
    let place = null, placeTimer = 0, placedAt = 0;

    function rememberPlace(hash, body) {
        try { place = { hash, position: JSON.parse(body).value }; } catch (_) { return; }
        const wait = placedAt + 600 - Date.now();
        if (wait <= 0 || document.visibilityState === 'hidden') writePlace();
        else placeTimer ||= setTimeout(writePlace, wait);
    }

    function writePlace() {
        clearTimeout(placeTimer);
        placeTimer = 0;
        placedAt = Date.now();
        try { history.replaceState({ ...history.state, pdfvPlace: place }, ''); } catch (_) {}
    }

    // The fragment Vimium's exclusion rule matches, from the first moment.
    // `#page=0` until the reader knows its page: the later change to a real
    // page also makes Vimium read the address again.
    function setPageFragment(page) {
        // This script runs on until the reload has arrived (checkSource).
        if (reloading) return;
        try {
            const pdfvFragment = '#page=' + page;
            history.replaceState({ ...history.state, pdfvFragment }, '', location.pathname + location.search + pdfvFragment);
        } catch (_) {}
    }

    // A site that opens its own PDF from a script keeps a handle on this tab
    // and can reach into its document. The keys it makes up must not work the
    // reader: quick open would write the whole library into the page.
    function ignoreMadeUpKeys() {
        for (const type of ['keydown', 'keypress', 'keyup']) {
            window.addEventListener(type, (event) => { if (!event.isTrusted) event.stopImmediatePropagation(); }, true);
        }
    }

    // ------------------------------------------------------------------
    // The bridge: a hidden extension frame that talks to the daemon.
    // ------------------------------------------------------------------

    function randomToken() {
        const bytes = crypto.getRandomValues(new Uint8Array(24));
        return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }

    function openBridge() {
        return new Promise((resolve, reject) => {
            const token = randomToken();
            const frame = document.createElement('iframe');
            frame.id = 'pdfv-bridge';
            frame.setAttribute('aria-hidden', 'true');
            frame.tabIndex = -1;
            frame.style.cssText = 'display:none!important';
            const timer = setTimeout(() => reject(new Error('bridge did not answer')), 8000);
            const registered = chrome.runtime.sendMessage({ type: 'pdfv-bridge-token', token }).catch(() => false);
            frame.addEventListener('load', async () => {
                try {
                    if (!await registered) throw new Error('bridge token refused');
                } catch (error) { reject(error); return; }
                const channel = new MessageChannel();
                channel.port1.onmessage = (event) => {
                    clearTimeout(timer);
                    if (event.data && event.data.ready) resolve(channel.port1);
                    else reject(new Error('bridge refused'));
                };
                frame.contentWindow.postMessage({ pdfv: 'connect', token }, new URL(frame.src).origin, [channel.port2]);
            }, { once: true });
            frame.src = chrome.runtime.getURL('bridge.html');
            // On the root, not the body: the shell replaces the body.
            document.documentElement.appendChild(frame);
        });
    }

    function createClient(port) {
        let next = 1;
        const waiting = new Map();
        port.onmessage = (event) => {
            const msg = event.data || {};
            const entry = waiting.get(msg.id);
            if (!entry) return;
            waiting.delete(msg.id);
            if (msg.ok) entry.resolve(msg.result);
            else entry.reject(Object.assign(new Error(msg.error || 'bridge error'), { aborted: !!msg.aborted }));
        };
        function call(message, signal, transfer = []) {
            if (!connected()) return Promise.reject(new Error('extension reloaded'));
            const id = next++;
            return new Promise((resolve, reject) => {
                if (signal && signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
                waiting.set(id, { resolve, reject });
                port.postMessage(Object.assign({ id }, message), transfer);
                if (signal) {
                    signal.addEventListener('abort', () => {
                        if (!waiting.delete(id)) return;
                        port.postMessage({ op: 'abort', target: id });
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                }
            });
        }
        // A daemon path → Response, as window.fetch would give on its origin.
        function daemonFetch(url, init) {
            init = init || {};
            const headers = {};
            if (init.headers) new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
            const message = { op: 'fetch', url: String(url), init: {
                method: init.method, headers, cache: init.cache,
                body: init.body == null ? null : String(init.body),
            } };
            return call(message, init.signal).then((r) => {
                const empty = r.status === 204 || r.status === 205 || r.status === 304;
                return new Response(empty ? null : r.body || r.blob,
                    { status: r.status, statusText: r.statusText, headers: r.headers });
            }, (error) => {
                if (error.name === 'AbortError') throw error;
                throw new TypeError('daemon request failed: ' + error.message);
            });
        }
        return { call, fetch: daemonFetch };
    }

    // ------------------------------------------------------------------
    // Leaving: the browser's own viewer, another document, the library.
    // ------------------------------------------------------------------

    function nativeUrl() {
        return pageUrl + (pageUrl.includes('?') ? '&' : '?') + PASSTHROUGH;
    }

    function navigate(url, newTab, hash) {
        if (!connected()) return;
        // The service worker moves the tab: a web page may not go to file://.
        // With the hash it can read the stored copy if the address fails.
        chrome.runtime.sendMessage({ type: 'pdfv-navigate', url, newTab: !!newTab, hash }).catch(() => {
            if (!newTab) location.href = url;
        });
    }

    function leave(url) {
        // A local PDF's bare address would bring the reader back.
        if (/^file:/.test(url) && !url.includes(PASSTHROUGH)) {
            url += (url.includes('?') ? '&' : '?') + PASSTHROUGH;
        }
        if (/^https?:/.test(url) || location.protocol === 'file:') location.replace(url);
        else navigate(url, false);
    }

    function toNative(reason) {
        console.warn('pdf_viewer: opening in the browser\'s viewer —', reason);
        location.replace(nativeUrl() + (requestedHash || ''));
    }

    // ------------------------------------------------------------------
    // The reader: shell markup from the daemon, then the overlay.
    // ------------------------------------------------------------------

    function loaded(link) {
        return new Promise((resolve) => {
            link.addEventListener('load', resolve, { once: true });
            link.addEventListener('error', resolve, { once: true });
            setTimeout(resolve, 1500);
        });
    }

    function loadStylesheet() {
        // The font sheet is independent. Viewer geometry is ready as soon
        // as overlay.css itself loads, even while the font swaps in.
        const fonts = document.createElement('link');
        fonts.rel = 'stylesheet';
        fonts.href = asset('fonts/fk.css');
        document.head.appendChild(fonts);
        const css = document.createElement('link');
        css.id = 'pdf2html-overlay-css';
        css.rel = 'stylesheet';
        css.href = asset('overlay.css');
        const ready = loaded(css);
        document.head.appendChild(css);
        return ready;
    }

    function loadIconAfterRaster(client, href) {
        // Figure extraction takes a PDFium worker. Keep it outside the first
        // visible page's work, with a fallback when a raster never arrives.
        const timer = setTimeout(loadIcon, 2000);
        document.addEventListener('load', onImage, true);
        document.addEventListener('pdf2html-raster-ready', onImage, true);
        function onImage(event) {
            const img = event.target;
            if (img?.matches?.('.pf img.bi') && img.naturalWidth > 1) loadIcon();
        }
        function loadIcon() {
            clearTimeout(timer);
            document.removeEventListener('load', onImage, true);
            document.removeEventListener('pdf2html-raster-ready', onImage, true);
            client.fetch(href).then((r) => r.ok ? r.blob() : null).then((blob) => {
                if (!blob) return;
                const link = document.createElement('link');
                link.id = 'pdf2html-favicon';
                link.rel = 'icon';
                link.href = URL.createObjectURL(blob);
                document.head.appendChild(link);
            }).catch(() => {});
        }
    }

    function prepareShell(shellText, client) {
        const shell = new DOMParser().parseFromString(shellText, 'text/html');
        // The overlay loads rasters through the bridge, including the first
        // one. Never load daemon paths relative to the PDF's origin.
        shell.querySelectorAll('img[src]').forEach((img) => img.removeAttribute('src'));

        const head = document.head;
        head.querySelectorAll('style, title').forEach((node) => node.remove());
        const title = document.createElement('title');
        title.textContent = shell.title || fileName();
        head.appendChild(title);
        shell.head.querySelectorAll('meta[name], style').forEach((node) => head.appendChild(document.adoptNode(node)));

        const icon = shell.head.querySelector('link[rel="icon"]');
        if (icon) loadIconAfterRaster(client, icon.getAttribute('href'));

        for (const attr of Array.from(shell.documentElement.attributes)) {
            document.documentElement.setAttribute(attr.name, attr.value);
        }
        return document.adoptNode(shell.body);
    }

    function createStorage(stored) {
        // A preference changed in another reader tab reaches this one as the
        // storage event the overlay already follows on the daemon's origin.
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local') return;
            for (const [key, change] of Object.entries(changes)) {
                if (change.newValue === undefined) delete stored[key];
                else stored[key] = String(change.newValue);
                if (key.startsWith('pdf2html-')) {
                    window.dispatchEvent(new StorageEvent('storage', { key, newValue: change.newValue === undefined ? null : String(change.newValue) }));
                }
            }
        });
        return {
            getItem: (key) => (Object.prototype.hasOwnProperty.call(stored, key) ? stored[key] : null),
            setItem: (key, value) => {
                if (stored[key] === String(value)) return;
                stored[key] = String(value);
                if (connected()) chrome.storage.local.set({ [key]: String(value) }).catch(() => {});
            },
            removeItem: (key) => {
                delete stored[key];
                if (connected()) chrome.storage.local.remove(key).catch(() => {});
            },
        };
    }

    // Decode while the page tree and modules are still being mounted. Only
    // an exact revision/page/width match can claim the image. A canceled
    // request cannot mint a late blob URL after its tab has moved on.
    function prepareRaster(answer, client) {
        const url = answer?.preload;
        if (!url || (requestedPage && !url.includes('/p/' + requestedPage + '/'))) return null;
        const image = new Image();
        const abort = new AbortController();
        async function decode() {
            let blob;
            if (answer.png && Uint8Array.fromBase64) {
                blob = new Blob([Uint8Array.fromBase64(answer.png)], { type: 'image/png' });
                delete answer.png;
            } else {
                const result = await client.call({ op: 'fetch', url, init: {} }, abort.signal);
                if (result.status !== 200 || abort.signal.aborted) return false;
                blob = result.blob;
            }
            image.src = URL.createObjectURL(blob);
            await image.decode();
            return true;
        }
        const initial = { url, image, abort, figuresPending: !!answer.figuresPending, decoded: decode().catch(() => false) };
        initial.timer = setTimeout(() => {
            initial.expired = true;
            abort.abort();
            if (image.src) URL.revokeObjectURL(image.src);
            image.removeAttribute('src');
            initial.image = initial.decoded = null;
        }, 3000);
        return initial;
    }

    function createTransport(client, stored, readerPath, warm, initial, { state: readerState, landing }) {
        const query = new URLSearchParams(readerPath.includes('?') ? readerPath.slice(readerPath.indexOf('?') + 1) : '');
        const entryHash = readerPath.match(/^\/r\/([a-f0-9]{6,32})\//)?.[1];
        // The overlay reads its hash and some addresses from the page, where
        // the site that opened this tab can change them (ignoreMadeUpKeys).
        // Whatever they say, only this document and the few addresses that
        // name none come through, spelled as the overlay spells them: the
        // daemon would also read `%35` as 5.
        const own = new RegExp(`^/(?:r/|entry/|mapping/)?${entryHash}(?:/[\\w./-]*)?$`);
        const shared = /^\/(?:library|openapi\.json|read|local-file\/(?:check|current))$/;
        function foreign(url, picture) {
            const { pathname, searchParams } = new URL(url, VIEWER);
            return !own.test(pathname) && (picture || !shared.test(pathname)
                || searchParams.getAll('hash').some((hash) => hash !== entryHash));
        }
        const refuse = () => Promise.reject(new TypeError('not an address of this document'));
        // The bridge iframe goes away with the document. In particular
        // it cannot reliably deliver the pagehide write on a quick switch.
        // Start the message synchronously, before awaiting any bridge work.
        function readerFetch(url, init) {
            if (foreign(url)) return refuse();
            if (entryHash && init?.method === 'PUT' && url.startsWith('/entry/' + entryHash + '/state/')) {
                if (url.endsWith('/position')) rememberPlace(entryHash, init.body);
                if (!connected()) return Promise.reject(new Error('extension reloaded'));
                return chrome.runtime.sendMessage({ type: 'pdfv-save', url, body: init.body })
                    .then(result => {
                        if (!result?.status) throw new Error('state write failed');
                        return new Response(result.body, { status: result.status });
                    });
            }
            return client.fetch(url, init);
        }
        let address;
        function resolveAddress(href) {
            const entry = href.match(/^\/r\/([a-f0-9]{6,32})(?:\/|$)/);
            if (!entry) return null;
            if (!address || address.href !== href || performance.now() > address.expires) {
                const result = client.fetch('/extension/address/' + entry[1], { cache: 'no-store' })
                    .then(r => r.ok ? r.json() : null).catch(() => null);
                address = { href, expires: performance.now() + 1500, result };
            }
            return address.result;
        }
        // The fragment in the address bar is this script's. The overlay sees
        // the page the address came with, until it clears it (the reader has
        // moved on, overlay-navigation.js).
        let hash = requestedPage ? '#page=' + requestedPage : requestedHash;
        const fragmentOf = (url) => (String(url == null ? '' : url).match(/#.*$/) || [''])[0];
        return {
            fetch: readerFetch,
            warm,
            streamed: !!stream,
            sourceRef: query.get('local') || (/^https?:/.test(pageUrl) ? pageUrl : ''),
            readerState,
            ownPlace: !landing && keptPlace?.hash === entryHash ? keptPlace.position : null,
            storage: createStorage(stored),
            query,
            location: {
                get hash() { return hash; },
                get pathname() { return location.pathname; },
                get search() { return location.search; },
                get origin() { return location.origin; },
                get href() { return location.href; },
            },
            history: {
                replaceState: (_state, _title, url) => { hash = fragmentOf(url); },
                pushState: (_state, _title, url) => { hash = fragmentOf(url); },
            },
            takeImage: (url) => {
                if (!initial || initial.url !== url || initial.expired) return null;
                const image = initial;
                clearTimeout(image.timer);
                initial = null;
                return image;
            },
            image: (url, signal) => foreign(url, true) ? refuse() : client.call({ op: 'fetch', url: String(url), init: {} }, signal).then((r) => {
                if (r.status !== 200) throw new Error('HTTP ' + r.status);
                return URL.createObjectURL(r.blob);
            }),
            prepareOpen: resolveAddress,
            release: (src) => { try { URL.revokeObjectURL(src); } catch (_) {} },
            // A daemon address → where a tab shows it: the document's own URL
            // when it has one, else the daemon's page.
            open: async (href, newTab) => {
                let url = VIEWER + href;
                try {
                    const target = resolveAddress(href);
                    if (target) {
                        const answer = await target;
                        if (answer && answer.url) url = answer.url;
                    } else if (/^\/(?:read|view)\?url=/.test(href)) {
                        url = new URLSearchParams(href.slice(href.indexOf('?') + 1)).get('url') || url;
                    }
                } catch (_) {}
                navigate(url, newTab, href.match(/^\/r\/([a-f0-9]{6,32})(?:\/|$)/)?.[1]);
            },
            leave,
            url: (path) => VIEWER + path,
            post: (url, body) => { readerFetch(url, { method: 'POST', body }).catch(() => {}); },
            viewport: (width, dpr) => {
                const size = width + 'x' + dpr;
                if (stored['pdfv-viewport'] !== size && connected()) {
                    chrome.storage.local.set({ 'pdfv-viewport': size }).catch(() => {});
                }
            },
        };
    }

    // The address follows the page being read (debounced: every change makes
    // Vimium re-read the address).
    function followPage(first) {
        let shown = null, timer = null, pending = first;
        function write() {
            timer = null;
            if (pending === shown) return;
            shown = pending;
            setPageFragment(shown);
        }
        document.addEventListener('pdf2html-page-change', (event) => {
            const page = event.detail && event.detail.page;
            if (!page || page < 1) return;
            pending = page;
            if (timer) clearTimeout(timer);
            timer = setTimeout(write, 600);
        });
        // Another `#page=` typed or followed in this tab, or Back to an
        // earlier one: the overlay goes there (overlay-navigation.js), and
        // the new address is marked as this script's again.
        window.addEventListener('hashchange', () => {
            shown = null;
            if (timer) clearTimeout(timer);
            timer = setTimeout(write, 600);
        });
        write();
        document.addEventListener('visibilitychange', connected);
        window.addEventListener('focus', connected);
    }

    // Stock Vimium asks which keys to leave to this page when its script starts,
    // which can be before the browser has recorded the `#page=` fragment, and
    // again whenever the window gains focus. Its later re-checks on an address
    // change wait for DOMContentLoaded, which a stopped document never fires.
    // So, once the address is settled, move focus into a throwaway frame and
    // back: the window's focus event makes Vimium ask again. Only when this
    // tab already has focus; a background tab gets the real event later.
    function nudgeVimium() {
        if (!document.hasFocus()) return;
        // Anders Vimium recognizes the mounted reader directly.
        if (!document.dispatchEvent(new Event('pdf2html-vimium-probe', { cancelable: true }))) return;
        const active = document.activeElement;
        const frame = document.createElement('iframe');
        frame.setAttribute('aria-hidden', 'true');
        frame.tabIndex = -1;
        frame.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;border:0;pointer-events:none';
        document.documentElement.appendChild(frame);
        try {
            frame.contentWindow.focus();
            window.focus();
        } catch (_) {}
        frame.remove();
        if (active && active !== document.body && active.focus) active.focus({ preventScroll: true });
    }

    async function fetchSource(client, pending) {
        const claim = await pending;
        if (!claim || !claim.fetch) return;
        // Use the document's first-party network context and cookie jar.
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(new Error('PDF response did not start within 5 seconds')), 5000);
        const upload = { op: 'upload-source', openId: claim.id };
        try {
            const response = await fetch(pageUrl, {
                mode: 'same-origin', credentials: 'same-origin', cache: 'no-store',
                headers: claim.headers || {}, signal: controller.signal,
            });
            clearTimeout(timeout);
            const body = response.ok && ![204, 205].includes(response.status) ? response.body : null;
            await client.call({
                ...upload, status: response.status, headers: [...response.headers], body,
            }, undefined, body ? [body] : []);
        } catch (error) {
            await client.call({ ...upload, error: error.message });
        } finally {
            clearTimeout(timeout);
            controller.abort();
        }
    }

    // Keep the original MIME element attached until Chrome has delivered
    // every byte. Removing or reparenting it cancels the stream. The live
    // reader, selection, keyboard focus and scroll position stay in place.
    function mountDuringStream(body, found, client, resolvePageSizes) {
        const wrapper = document.body;
        const original = [...wrapper.children];
        for (const node of original) {
            node.style.cssText = 'position:fixed;inset:0;width:1px;height:1px;opacity:0;pointer-events:none';
            node.inert = true;
        }
        wrapper.removeAttribute('style');
        wrapper.append(...body.childNodes);
        if (found.outlinePending) {
            const outline = document.getElementById('outline');
            outline.setAttribute('aria-busy', 'true');
            outline.textContent = 'Loading outline…';
        }
        stream.finished.then(async result => {
            if (!result || result.hash !== found.hash) return location.reload();
            original.forEach(node => node.remove());
            // PDF links can reference an arbitrary other page. Add just
            // the anchors from the complete source, never a second text layer.
            const id = 'pf' + found.landing.toString(16);
            const target = document.getElementById(id)?.querySelector('.pc');
            if (!target) return;
            const shell = result.shell && new DOMParser().parseFromString(result.shell, 'text/html');
            if (found.deferSizes) resolvePageSizes(shell);
            if (shell?.title) document.title = shell.title;
            let page = shell && shell.getElementById(id);
            if (!page || page.hasAttribute('data-reader-pending')) {
                const size = Number(document.documentElement.dataset.readerTextRange);
                if (!size) return;
                const range = Math.floor((found.landing - 1) / size);
                const data = await client.fetch(found.reader + 'text/' + range + '.json').then(r => r.json());
                page = document.createElement('div');
                page.innerHTML = data.pages[found.landing - data.first];
            }
            if (found.figuresPending) {
                // Only the artwork is allowed to change on this path.
                const lines = element => Array.from(element.querySelectorAll('.t'), node => node.textContent);
                const early = lines(target), final = lines(page);
                if (early.length !== final.length || early.some((line, i) => line !== final[i])) return location.reload();
            }
            target.append(...page.querySelectorAll('a.l'));
        }).catch(error => console.warn('pdf_viewer: landing links unavailable', error));
    }

    async function open() {
        ignoreMadeUpKeys();
        if (stream && !document.head) {
            await new Promise(done => document.addEventListener('DOMContentLoaded', done, { once: true }));
        }
        const styles = loadStylesheet();
        styles.then(() => {
            if (opening.isConnected) opening.innerHTML = '<span>Opening…</span>';
        });
        const bridge = openBridge();
        // Start all requests before the history update. Vimium still sees
        // the exclusion fragment in this first, synchronous script turn.
        if (!stream) setPageFragment(requestedPage);
        const ready = bridge.then(createClient);
        // A very slow source can outlive the frame's handshake timeout.
        // The calls below still receive the original rejection.
        ready.catch(() => {});
        let available = ready, pendingImage;
        const client = {
            async call(msg, signal, transfer) {
                // Only the exact image requested by the reading preview
                // can arrive early. A zoom or a jump uses the normal bridge.
                if (pendingImage && msg.op === 'fetch' && msg.url === pendingImage) {
                    pendingImage = null;
                    const result = await stream.artwork;
                    if (result?.preload === msg.url && !signal?.aborted) {
                        const blob = new Blob([Uint8Array.fromBase64(result.png)], { type: 'image/png' });
                        delete result.png;
                        return { status: 200, blob };
                    }
                }
                return (await available).call(msg, signal, transfer);
            },
            fetch: (url, init) => available.then(c => c.fetch(url, init)),
        };
        if (claim) fetchSource(client, claim).catch((error) => console.warn('pdf_viewer: source transfer failed', error));
        const answer = await locate;
        if (stream) {
            if (answer?.landing) {
                if (answer.figuresPending) pendingImage = answer.preload;
                // The exact landing raster and text are already here.
                // Hold the other reads until the source is committed.
                if (answer.deferSizes) {
                    stream.finished = stream.finished.then(async result => {
                        if (!result || result.shell || result.hash !== answer.hash) return result;
                        // A very large shell may not fit in the stream reply.
                        return (await ready).call({ op: 'locate', answer: result, requestedPage, viewport });
                    }).catch(() => null);
                }
                available = stream.finished.then(result => {
                    if (!result || result.hash !== answer.hash) throw new Error('source changed');
                    return ready;
                });
                available.catch(() => {});
            }
            document.documentElement.removeAttribute('style');
            setPageFragment(requestedPage);
        }
        const initial = prepareRaster(answer, client);
        const found = answer?.shell ? answer : await client.call({
            op: 'locate', pageUrl, requestedPage, viewport, answer,
        });
        if (!found || !found.shell) {
            toNative(found && found.native ? 'the daemon left it to the browser' : 'no reader for this address');
            return;
        }
        const body = prepareShell(found.shell, client);
        const [[host, overlay], stored] = await Promise.all([modules, storage, styles]);
        // Mount with the saved theme and zoom before the browser can
        // present the unstyled or unscaled frames.
        if (found.landing) mountDuringStream(body, found, client, shell => mounted.resolvePageSizes(shell));
        else document.body.replaceWith(body);
        host.connect(createTransport(client, stored, found.reader, found.warm, initial, found));
        finishOpening();
        const mounted = overlay.mountOverlay();
        // A cached first page may already be visible before the handshake.
        // Never leave an unusable reader behind if it ultimately fails.
        ready.catch(error => toNative(error.message));
        followPage(requestedPage || 1);
        setTimeout(nudgeVimium, 250);
    }

    open().catch((error) => toNative(error && error.message || String(error)));
})();
