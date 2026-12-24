// The ordinary download is the only source we store. For a large, public
// arXiv paper, its response also identifies an exact published revision.
// Start at the end (cross-reference table, fonts and page tree). Only
// request other sections if PDFium needs them and they are still missing
// from the download. Never guess a revision, send credentials or redirect.
const sectionBytes = 1024 * 1024;
const arxivRoot = 'https://arxiv.org/pdf/';

function arxivRevision(meta, headers) {
    if (!meta.url.startsWith(arxivRoot)) return null;
    const id = meta.url.slice(arxivRoot.length).match(/^(\d{4}\.\d{4,5})(v[1-9]\d*)?(?:\.pdf)?$/);
    const name = meta.disposition?.match(/^inline;\s*filename="(\d{4}\.\d{4,5})(v[1-9]\d*)\.pdf"$/i);
    const total = Number(headers.get('content-length'));
    if (!id || !name || id[1] !== name[1] || (id[2] && id[2] !== name[2])
        || !Number.isSafeInteger(total) || total <= 2 * sectionBytes || total > 512 * sectionBytes
        || headers.get('accept-ranges') !== 'bytes' || headers.has('content-encoding')
        || !Number.isFinite(Date.parse(meta.modified))) return null;
    return { url: arxivRoot + name[1] + name[2], total };
}

function arxivTail(revision, firstPage) {
    const { total } = revision;
    // On a fast link the full response often beats a second request.
    // The handler can check its progress before asking for these bytes.
    if (total < 4 * sectionBytes) return { ...revision, tailBytes: 384 * 1024, delayed: true };
    // A first page often needs just the cross-reference table at the
    // end and a separate group of fonts. Don't download the gap between
    // them. A large file can be mostly images with a tiny directory.
    if (firstPage && total >= 8 * sectionBytes) {
        return { ...revision, tailBytes: 128 * 1024 };
    }
    // Small files only get this one range. Keep the page directory and
    // neighbouring fonts together without straddling a block if possible.
    const remainder = total % sectionBytes;
    const tailBytes = remainder >= 320 * 1024 && remainder < 640 * 1024
        ? Math.min(remainder, 384 * 1024) : 640 * 1024;
    return { ...revision, tailBytes };
}

// On a jump, the page tree, outline destinations and visible objects
// can live in three different parts of the paper. Leave room for the
// actual page when fetching small dictionaries and destination tables.
function jumpWindow(total, need, left, nearEnd, extra, directory, outline) {
    if (nearEnd) {
        const reach = !directory && !extra.length && need >= total - 768 * 1024 ? 768 * 1024 : sectionBytes;
        return [total - reach, reach];
    }
    if (directory) return [need - 32 * 1024, 320 * 1024];
    if (outline) {
        // Destinations can point backwards to other objects in this block.
        return extra.length ? [Math.floor(need / sectionBytes) * sectionBytes, sectionBytes]
            : [need - 16384, 192 * 1024];
    }
    if (extra.length === 2) {
        // Close a short gap if a length object was read before its stream.
        return [need - left < 512 * 1024 ? left : need - 128 * 1024, 1280 * 1024];
    }
    if (extra.length && extra[0][0] >= total - sectionBytes) return [need - 16384, 96 * 1024];
    return [need - 16384, 1280 * 1024];
}

// Stay within the chunk containing the first missing read. A distant
// directory entry is often followed immediately by compressed font data.
// Read around that offset instead of extending the tail by a whole MiB.
function arxivSection({ total, tailBytes }, firstPage, extra, budget, { need, directory, outline, outlineNeed }) {
    const tail = total - tailBytes;
    let left = sectionBytes, right = tail;
    for (const [base, length] of extra) {
        if (base > need) right = Math.min(right, base);
        else left = Math.max(left, base + length);
    }
    if (need < left || need >= right) return null;
    const distance = total - need;
    const nearEnd = right === tail && distance <= sectionBytes;
    const extendingTail = extra.length === 1 && right === extra[0][0] && right + extra[0][1] === tail;
    const hasBoundary = !directory && !nearEnd && Number.isSafeInteger(outlineNeed)
        && outlineNeed >= left && outlineNeed < right;
    // Destinations in a second outline block often follow the fonts.
    const back = outline && extra.length ? 128 * 1024 : 16384;
    let offset = need - back;
    let cap;
    if (!firstPage) {
        [offset, cap] = jumpWindow(total, need, left, nearEnd, extra, directory, outline);
    } else if (hasBoundary && outlineNeed > need && outlineNeed - need <= 1.5 * sectionBytes) {
        // A page's fonts and images are often grouped just before the
        // next outline destination. Include that boundary in the same
        // request when it fits, preserving the existing two-section cap.
        cap = Math.max(96 * 1024, outlineNeed - offset + 8192);
    } else if (hasBoundary && outlineNeed <= need) {
        // Neighbouring destinations can be just before a group of fonts.
        const adjacent = need - outlineNeed <= 128 * 1024;
        if (adjacent) offset = outlineNeed - 16384;
        cap = (adjacent ? 224 : 384) * 1024;
    } else if (extendingTail && distance <= sectionBytes) {
        // PDFium can read a font dictionary before its earlier stream.
        // On the last try round outwards with space for those neighbours.
        const step = sectionBytes / 4;
        const reach = Math.ceil((distance + 32 * 1024) / step) * step;
        offset = total - Math.min(sectionBytes, reach);
        cap = sectionBytes;
    } else if (nearEnd && !extra.length && directory && distance > 384 * 1024 && distance <= sectionBytes / 2) {
        // A small directory may stand alone just before the nearby fonts.
        cap = 192 * 1024;
    } else if (nearEnd) {
        // For a directory in the far half, cover the entire last block.
        const reach = extra.length ? 640 * 1024
            : (!directory && distance <= 320 * 1024 ? 320 * 1024 : sectionBytes / 2);
        offset = total - (distance <= reach ? reach : sectionBytes);
        cap = sectionBytes;
    } else if (outline) {
        cap = (extra.length ? 192 : 224) * 1024;
    } else if (directory || !extra.length) {
        cap = 96 * 1024;
    } else {
        cap = 384 * 1024;
    }
    offset = Math.max(left, offset);
    const length = Math.min(right - offset, budget, cap);
    return offset + length > need ? { offset, length } : null;
}

// arXiv can stamp every block of a large paper with its own SHA-256
// tag and modification date. Even a precondition using the original
// date can fail on a byte-identical block. Check the response instead,
// only at the explicitly versioned URL selected by arxivRevision().
const blockTag = /^"sha256:[0-9a-f]{64}"$/;
function sameRevision(h, meta) {
    if (h.get('content-disposition') !== meta.disposition) return false;
    const tag = h.get('etag'), date = h.get('last-modified');
    if (!Number.isFinite(Date.parse(date))) return false;
    if (tag !== meta.etag && blockTag.test(tag) && blockTag.test(meta.etag)) return true;
    return date === meta.modified && (!meta.etag || tag === meta.etag);
}

async function readSection(revision, meta, signal, offset, length) {
    const { url, total } = revision;
    const range = offset + '-' + (offset + length - 1);
    const response = await fetch(url, {
        signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
        redirect: 'error', priority: 'high',
        headers: { Range: 'bytes=' + range },
    });
    const h = response.headers;
    if (response.status !== 206 || response.url !== url || h.has('content-encoding')
        || h.get('content-type') !== 'application/pdf'
        || h.get('content-range') !== 'bytes ' + range + '/' + total
        || Number(h.get('content-length')) !== length
        || !sameRevision(h, meta)) {
        response.body?.cancel().catch(() => {});
        throw new Error('unconfirmed arXiv revision');
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== length) throw new Error('short section');
    return { offset, bytes };
}
