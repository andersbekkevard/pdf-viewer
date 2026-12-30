// Local-file polling belongs to the tab: no server watcher survives pagehide.
export function createLiveReload(core) {
    var window = core.window, prefs = core.prefs;
    var daemon = core.daemon;
    var query = daemon ? daemon.query : new URLSearchParams(window.location.search);
    var path = query.get('local'), stamp = query.get('stamp');
    var timer = null, controller = null, stopped = false, candidate = null, epoch = 0;
    function stop() {
        stopped = true; epoch++;
        clearTimeout(timer);
        if (controller) controller.abort();
    }
    async function poll() {
        if (stopped || !prefs.get('liveReload') || !path) return;
        var run = epoch;
        controller = new AbortController();
        try {
            var response = await core.fetch('/local-file/check?' + new URLSearchParams(
                { path: path, stamp: stamp, hash: core.entryHash() || '' }),
                { cache: 'no-store', signal: controller.signal });
            var result = response.ok ? await response.json() : {};
            if (run !== epoch || stopped || !prefs.get('liveReload')) return;
            // The same bytes under a new stamp: the file was touched, not changed.
            if (result.status === 'unchanged' && result.stamp) stamp = result.stamp;
            if (result.status === 'changed' && candidate === result.stamp) {
                // /read copies the saved state to the new version.
                await core.documentState.sync();
                // Fetch first: a truncated/invalid PDF returns 409 and leaves this tab intact.
                if (run !== epoch) return;
                var opened = await core.fetch('/read?' + new URLSearchParams({ path: path }),
                    { cache: 'no-store', redirect: 'follow', signal: controller.signal });
                if (run === epoch && opened.ok && !stopped && prefs.get('liveReload')) {
                    // At the PDF's own address a reload opens the new bytes. The
                    // extension that shows them there may be older than reopen().
                    if (daemon.reopen) daemon.reopen(opened.url, core.place());
                    else window.location.reload();
                    return;
                }
            }
            candidate = result.status === 'changed' ? result.stamp : null;
        } catch (_) { /* save in progress, deleted file, or daemon unavailable: retry */ }
        if (run === epoch && !stopped && prefs.get('liveReload')) timer = setTimeout(poll, 500);
    }
    function start() {
        stop(); stopped = false; candidate = null;
        if (path && prefs.get('liveReload')) timer = setTimeout(poll, 500);
    }
    prefs.onChange('liveReload', start);
    window.addEventListener('pagehide', stop);
    window.addEventListener('pageshow', start);
    // At a PDF's own web address there is no local file to poll.
    var web = daemon?.embedded && /^https?:/.test(daemon.location.href);
    if (!web && !path && core.entryHash()) {
        core.fetch('/local-file/current?hash=' + core.entryHash(), { cache: 'no-store' })
            .then(function (r) { return r.ok ? r.json() : {}; })
            .then(function (info) { path = info.path; stamp = info.stamp; if (!stopped) start(); })
            .catch(function () {});
    }
    start();
    return { stop: stop };
}
