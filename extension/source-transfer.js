// Shared by the service worker and the in-place bridge. Both define DAEMON.

const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
// The bytes go to the daemon in pieces of about this size as they arrive, so
// the extension never holds a whole large PDF: a service worker buffering a few
// hundred MB was killed mid-upload in Chromium.
const UPLOAD_PIECE_BYTES = 4 * 1024 * 1024;

// Resolves true when the daemon still wants more of this open.
async function putOpen(id, body, headers, { offset = 0, done = true } = {}) {
    const resp = await fetch(`${DAEMON}/extension/open/${id}?offset=${offset}&done=${done ? 1 : 0}`, {
        method: 'PUT', headers, body,
    });
    if (!resp.ok) return false;
    const answer = await resp.json().catch(() => ({}));
    return answer.accepted !== false;
}

function concatBytes(parts, total) {
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.byteLength;
    }
    return out;
}

// Like the daemon (sources.py), allow bytes before the header.
const HEADER_BYTES = 1024;
const isPdf = (bytes) => new TextDecoder('latin1').decode(bytes.subarray(0, HEADER_BYTES)).includes('%PDF');

// Stream a fetch response to the daemon in pieces. Throws on a non-PDF.
async function uploadResponse(id, resp, readTimeoutMs = 0) {
    if (resp.status === 304) {
        if (!(await putOpen(id, '', { 'X-Source-Not-Modified': '1' }))) {
            throw new Error('cached source no longer matches the conditional request');
        }
        return 0;
    }
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    if (!resp.body) throw new Error('empty response');
    if (Number(resp.headers.get('content-length') || 0) > MAX_SOURCE_BYTES) {
        throw new Error('source larger than 512 MB');
    }
    const headers = {
        'X-Source-ETag': resp.headers.get('etag') || '',
        'X-Source-Last-Modified': resp.headers.get('last-modified') || '',
        'X-Source-Content-Type': resp.headers.get('content-type') || '',
        'X-Source-Content-Disposition': resp.headers.get('content-disposition') || '',
    };
    const reader = resp.body.getReader();
    let parts = [];
    let pending = 0;
    let offset = 0;
    let checked = false;
    // One piece uploads while the next is read: at most two in memory.
    let inflight = Promise.resolve(true);
    try {
        while (true) {
            const read = reader.read();
            let timeout;
            const { done, value } = await (readTimeoutMs ? Promise.race([
                read,
                new Promise((_, reject) => {
                    timeout = setTimeout(
                        () => reject(new Error('PDF download stopped responding')), readTimeoutMs,
                    );
                }),
            ]).finally(() => clearTimeout(timeout)) : read);
            if (value && value.byteLength) {
                parts.push(value);
                pending += value.byteLength;
            }
            if (!checked && (pending >= HEADER_BYTES || done)) {
                if (!isPdf(concatBytes(parts, pending))) {
                    throw new Error(`got ${headers['X-Source-Content-Type'] || 'unknown content'}, not a PDF (signed out?)`);
                }
                checked = true;
            }
            if (offset + pending > MAX_SOURCE_BYTES) throw new Error('source larger than 512 MB');
            if (pending >= UPLOAD_PIECE_BYTES || done) {
                const piece = concatBytes(parts, pending);
                parts = [];
                if (!(await inflight)) throw new Error('the daemon gave up on this open');
                inflight = putOpen(id, piece, headers, { offset, done });
                offset += pending;
                pending = 0;
            }
            if (done) {
                if (!(await inflight)) throw new Error('the daemon gave up on this open');
                return offset;
            }
        }
    } finally {
        reader.cancel().catch(() => {});
    }
}

function reportSourceError(id, message) {
    const reason = String(message).replace(/[^\x20-\x7e]/g, '?');
    return putOpen(id, '', { 'X-Fetch-Error': reason || 'fetch failed' });
}
