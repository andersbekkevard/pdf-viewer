# Reading a PDF at its own address

The reader is built in the tab at the PDF's own URL or `file://` path. The
address bar shows `https://arxiv.org/pdf/2401.00001#page=3`, not a
`localhost:7435` address. ADR 0016 has the decision; this is how it works.

The daemon's own pages (`http://localhost:7435/r/<hash>/`, the library, the
home page) still exist. A document falls back to its daemon page when its own
address cannot be used, and the checks that run without the extension use it.

## What happens on an open

Chrome 151 and later can hand an inline, top-level PDF to a
[registered PDF handler](https://developer.chrome.com/docs/extensions/reference/api/mimeHandler).
The extension registers `mime.html` for `application/pdf`. An ordinary PDF
open, including one behind sign-in, needs one request to the host.
Large public arXiv downloads can also supply a page before the full
response arrives, as described below.

1. **Identify the response.** The static rules mark inline GET responses
   with `Server-Timing: pdfv`. They preserve the content type and filename
   and leave downloads alone. The worker sees Chrome's response type in
   `webRequest.onResponseStarted`. A short-lived per-tab record lets the
   top-level script start module imports and connect the hidden bridge
   while Chrome loads the handler. It also supplies the response's ETag,
   which Chrome filters out of the stream metadata. Navigation, expiry
   and closing the tab clear pending work. A request that looks like a PDF
   also wakes the daemon's idle workers (`POST /extension/wake`,
   [reader.md](reader.md#rasters)).
   **A revision the daemon already stores is not read again.** The worker
   sends the response's address, `ETag`, date and length to
   `POST /extension/revisit`. When they are the ones stored with the file
   (without an `ETag`, both the date and the length), the answer is the same
   landing reader as below, and `page.js` mounts it as it does a local file,
   closing the handler and its stream. Any difference answers `{}` and the
   steps below run.
   A response served entirely from Chrome's cache says nothing about the
   host's current version. The stored copy is shown at once and the host is
   asked behind it, with the same validators and the tab's own session
   (`checkSource`). A 304 leaves the page alone. A new version, a redirect
   to a sign-in page or an error reloads the tab, which opens whatever the
   host now has, unless the tab is already on its way elsewhere. With no connection the stored copy stays. When the daemon
   does not store that revision the tab reloads first, once.
   A response already validated by the host can also set
   `fromCache` but transferred response headers, so it proceeds directly.
2. **Read the original bytes.** The private handler checks the original
   address with the top-level script and reads the browser's one-use
   stream as a Blob. It passes the original URL, filename, validators and
   requested viewport along with the PDF to `POST /extension/stream` on
   loopback. The daemon checks the address and disabled status, enforces
   the 512 MB limit and PDF signature, writes a temporary file and
   atomically publishes a complete response. Identical bytes keep the
   existing revision. A stream alone provides no evidence that a site
   requires sign-in. The older sign-in host list stays unchanged.
3. **Prepare the landing page.** Both `/extension/stream` and
   `/extension/locate` can include the shell, reading state, first raster
   address and a small finished image. Chrome decodes the predicted
   image during setup. The overlay accepts it only for the exact page,
   revision and width. Larger shells use the ordinary reader route.
   The landing image takes precedence over neighboring transfers. A
   stream with its visible text present starts fetching the other text
   ranges after the first sharp image. Direct requests for text still
   take priority. The finder requests the library on first use if it
   opens before the initial frame. Quotes and `:path` can read the original
   address while that request is pending.
4. **Mount at the original address.** When the source is safe on disk,
   `page.js` replaces the browser wrapper's body with the reader. Its
   controls and text live in the top document so Vimium and Chrome find
   can use them. The overlay uses the extension's own styles, fonts and
   JavaScript. The authenticated `bridge.html` frame carries remaining
   requests over a message port, using blobs for images and transferable
   buffers for text. If the handler cannot provide a reader it hands
   control back to Chrome's built-in viewer.

The outer page owns the opening surface across the body swap. A charcoal
surround and a sheet matching the saved theme appear while Chrome loads
the document. The private handler has no second loading animation. After
250 ms the sheet can show “Opening…”. As soon as the page geometry is ready
the real sheet replaces the placeholder. The first painted raster clears
the status. A slow or failed request cannot leave a cover over the text.

### Reading a large arXiv paper during transfer

For a fresh navigation to a numeric paper ID under `https://arxiv.org/pdf/`,
the private handler can render the requested page from part of the file.
It requires an inline response naming the exact published version, known
length over 2 MiB, a modification date and support for byte ranges.
It skips reloads and browser cache hits. The daemon declines when the entry
is disabled, a source is already available or the reader has saved state.

Below 4 MiB the handler lets the download run for 180 ms. If the
first MiB has arrived by then, the ordinary response is sufficient.
Otherwise the handler asks for the last 384 KiB.

From 4 MiB onwards, the top document confirms a fresh navigation and
the service worker requests a section at the end while Chrome starts the
private handler. For a first page in any file of at least 8 MiB it starts
with 128 KiB. Even an image-heavy paper can have a small page directory.
Direct jumps and smaller documents use 320 to 384 KiB when the last
block can cover that much but less than 640 KiB. Otherwise they use 640 KiB.
Only that tab's `mime.html` can redeem the one-use ticket. Navigation,
tab closure, cancellation or a five-second timeout discards it. If the
worker lacks the response information, the handler can start the request
itself. All supplementary requests use the exact versioned address and
send no credentials or referrer. They cannot follow a redirect.

Chrome continues reading the original response. For a paper of at least
8 MiB the handler can keep up to 32 MiB from the front for a first page,
or 8 MiB for a direct jump. It stops the copy as soon as it has the
page and any pending illustration. It can try PDFium once the tail and the
first 32 KiB have arrived for a first page, or 128 KiB for a jump. If
PDFium needs more of the first MiB, the handler uses the incoming stream.
On a direct jump into a file from 4 to under 8 MiB, an image near the
front can extend beyond the first MiB. The handler can try one longer
prefix of up to 6 MiB from that same stream. When the download ends,
the handler starts storing the complete response and stops asking for
sections. A page already rendering can appear during storage. Since
returning the complete shell closes Chrome's stream handler, the daemon
lets that render compete with the complete file's first image for up to
half a second. It returns immediately if the full image is ready. An
ordinary open with no render in progress never waits for this.

Only files of at least 8 MiB can request additional sections. For a
distant page directory the handler can read around the requested offset,
skipping the gap to the tail. It uses any bytes already in memory. For a
missing section within the prefix, it takes whichever copy arrives first
and cancels any outstanding request for it. A first page can use up to
two extra sections. A jump
can use three when the page tree, destinations and graphics are scattered.
Both share the same limit of 2 MiB total for all extra sections.

First-page reads near the end start with the directory and nearby fonts.
When PDFium reads backwards from a font dictionary into its stream, the
last request can extend the existing tail to a 256 KiB boundary, within
the final MiB. If all extra sections are there and a cover illustration
needs data near the front, the handler tries the first missing read plus
16 KiB for adjacent objects, keeping any longer prefix already available
up to 4 MiB. If at least 512 KiB is still missing and one request remains,
it can ask for roughly the second half of the gap while the original
stream supplies the first. This stays within the same two-request, 2 MiB
budget and never requests any of the first MiB. A refusal falls back to
the stream. The handler verifies the joined bytes against the original.
If the page needs another object, it can make one final attempt with
the first 4 MiB of the original without another network request.

Following a bookmark can require a read from a distant page. If this
happens while reading the cover, the handler can accept the exact cover
without the bookmarks. When the cover also needs bytes, the worker
reports both offsets. The next destination often marks the end of a
group of fonts and figures. The handler can include it in the same
request, within the original two-section budget. An offset in the
first MiB comes from the original stream.

The handler checks the range, length, PDF type and revision filename.
Normally the modification date and any original entity tag must also
match. Some arXiv responses assign a distinct SHA-256 tag and date to
each block of a single published version. Only when both tags use that
format and differ may the section have a different valid date. No block
tag substitutes for checking file contents. The handler compares every
supplementary section against the complete download. A mismatch forces
a normal reload with early rendering disabled.

`POST /extension/landing` can return a page with lossless pixels and text
or the offset of the first missing read. It cannot write a
partial file or create a library entry. The requested page and first
page have exact dimensions. Measuring other pages can wait until the
download ends. A [reading preview](reader.md) can show the text while a
large figure downloads. The viewer labels it “Loading figures…” and
keeps the real image request pending. If the original stream reaches
the end of that illustration while later pages are still arriving, the
handler can supply the missing bytes to the daemon over loopback. This
does not request the illustration again from arXiv.

The browser's original handler stays attached. Other pages, document-wide
search and destination links can still need the complete response. Once
`/extension/stream` has stored it, the reader corrects empty frames, adds
links and any deferred outline, and replaces a temporary preview with the full raster. The text,
selection and reading position stay in place. A text mismatch during a
preview forces a normal reload. If no early page succeeds, the ordinary
download still opens the document.

### Other opening paths

**Local files.** The worker begins a local lookup after Chrome identifies
a PDF. Chrome's generated HTML wrapper would start a guest process even
for a file the daemon can read directly. For a local PDF with that wrapper,
the script stops the guest startup and begins loading its own modules.
Only confirmation of the same PDF response from the worker lets the
script mount a reader. A different wrapper still uses the response check.
File reloads can include a page fragment, which the worker separates
from the source path before checking the address. Live reload and normal
file-access settings still apply.

**Compatibility.** The worker disables the separate `pdf_text` ruleset
when the registered handler is available. Otherwise the response becomes
a plain text document and the script stops the download. The same
compatibility route handles `application/x-pdf` and PDF filenames served
as binary streams. The daemon resolves the address in `/extension/locate`
and can request a browser fetch for a sign-in host. This path also handles
`wait` responses and per-entry rules for cached addresses that now return
a sign-in page. A disabled or passthrough address keeps the native viewer.

## The overlay's side: `overlay-daemon.js`

Overlay modules never build an absolute daemon URL, read `localStorage`
directly or assign `location` to move between documents. They use the
`daemon` object: `fetch`, `storage`, `image`/`setImage`, `open`, `leave`,
`url`, `post`, `viewport`, `location`, `history`. On the daemon's origin these
are the browser's own. In place, the page script connects replacements:

| Capability | In place |
|---|---|
| `fetch` | Returns a `Response`. State writes use the service worker so the last save outlives the bridge on tab closure. Other requests use the bridge. |
| page images | fetched through the bridge, shown as `blob:` URLs, revoked on release |
| `storage` | `chrome.storage.local` (preferences are copied once from the daemon origin's `localStorage`) |
| `open(href)` | the document's own address (`GET /extension/address/<hash>`), navigated by the service worker |
| `location.hash`, `history` | the page the address came with; the real fragment belongs to the page script |

A relative URL in overlay code would go to the PDF's site. That is a privacy
leak as well as a bug: use the `daemon` object.

## The `#page=` fragment and Vimium

For a reader at a `file://` address, Chrome must allow file access separately
for Vimium and the PDF Viewer extension. See [Vimium setup](keybindings.md#vimium-setup).

The reader follows the standard PDF page fragment. A link ending in
`#page=7` opens on page 7. The fragment updates 600 ms after a page change.
A new `#page=` typed or followed in an open reader goes to that page, and Back
returns. A named section works the same way, as `#nameddest=section.3` or as
`#section.3`: the daemon looks the name up in the PDF (`/r/<hash>/dest`). A name
the PDF does not have opens the document at the last place read.

The daemon keeps one position per document, the last one read in any tab, and
a newly opened tab starts there. A tab that is loaded again (reload, Back, a
restart of Chrome) returns to its own place instead, which the page script
keeps in the history entry's state (`pdfvPlace`). Returning there does not
change the shared position; reading on does.

Anders Vimium checks the reader's representation and page counter at key
time. Only normal mode passes reader keys. The fork acknowledges a
cancelable `pdf2html-vimium-probe` event so the viewer can leave focus alone.
For local letter marks the fork dispatches `pdf2html-vimium-mark` on the
counter. The reader accepts only `mark a` or `jump a` (letters a through z).
With an older reader, Vimium keeps its own marks.

Stock Vimium uses the fragment to match its `*#page=*` rule. Its first
check can precede the fragment, and a stopped PDF document never fires
the usual `DOMContentLoaded` recheck. In a focused tab without a probe
acknowledgment the viewer briefly focuses a temporary frame and returns
focus to the page, triggering a fresh address check.

## Between the two addresses

- A tab that opens `/r/<hash>/` on the daemon (the library, an old link, the
  open script) is sent to the document's own address when it has one.
- When that address fails (offline, a redirect to a sign-in page or a page in
  place of the PDF), or a cached document's URL fails on a direct visit, the
  tab goes to the daemon's page with `_pdfvw=local`, which the page script
  leaves alone. When the very address a document was stored from answers with
  an error other than 401, the stored copy is read, at that address when the
  error has a body. Another query on the same path shows the site's answer.
- A local file that was moved or deleted has no address of its own any more:
  the daemon's page shows the stored snapshot.
- A local file moves to its `file://` address only when the extension has
  "Allow access to file URLs".

## Restarts

- **The daemon** is started again by launchd within seconds. The bridge
  repeats a request that finds nobody there for up to 12 seconds, so pages
  scrolled to meanwhile still appear and a PDF opened meanwhile still gets the
  reader. After 10 seconds without an answer the worker counts the daemon as
  down, and PDFs go straight to Chrome's own viewer until it answers.
- **The extension**: an update or a reload cuts open readers off from the
  worker and the bridge. The new worker loads those tabs again, one at a time
  (`reloadOpenReaders`). A tab it missed repairs itself: the page script
  notices when it is shown, focused, scrolled or asks for anything, and loads
  the document again after a second, at the tab's own place.
- **Chrome** opens its old tabs while the worker is still starting. A local PDF
  whose response the worker missed is loaded once more, instead of being left
  to Chrome's own viewer.

## Dark pages and Anders Dark Mode

Anders Dark Mode (Anders' browser-extensions repository) owns Option+N in
Chrome, so the key never reaches a reader. Its service worker first asks this
extension's worker (`pdfv-toggle-dark`, accepted only from Dark Mode's pinned
ID), which asks the tab's page script; on a reader the script sends the
overlay its `pdf2html-toggle-dark` event and answers with the new state. Only
when no reader answers does Dark Mode use Dark Reader, and Dark Reader stays
off any page carrying the `pdfv` Server-Timing entry. In place, preferences
live in `chrome.storage.local`; the page script turns a change made in
another reader tab into the `storage` event the overlay follows.

## Security

- The daemon gains no CORS headers. Only the extension can reach it.
- The daemon answers only to `localhost` and `127.0.0.1`. A site can point its
  own name at this machine (DNS rebinding); those requests get a 400.
- `bridge.html` is web-accessible, so any site can frame it. It serves only a
  page script that registered a random token for its tab with the service
  worker over extension messaging, which a web page cannot send. It accepts
  daemon paths only, never a caller-chosen URL.
- A site that opens its own PDF from a script shares the reader's origin and
  keeps a handle on the tab, so it can read and change the document. The
  reader ignores key events a script made up, and its transport refuses the
  address of any other document, whatever the page's markup says. What Anders
  opens there himself, such as the list behind `⌘P`, that site could read.
- A timing header alone grants no access on an HTML page. The stream
  reader verifies the private handler's extension identity, sender URL
  and original tab address. Only PDF bytes and selected document metadata
  reach loopback. Browser cookies and authentication headers stay in Chrome.
- The stream upload requires a custom header and PDF media type. A normal
  page cannot send it across origins without a successful preflight.

## Costs and limits

- The tab contacts the source on every web open. The compatibility route
  can make a second request. Opening a cached document when its host is
  unreachable uses the daemon's local reader.
- Chrome reads `background.js` from disk when the worker restarts but keeps
  the manifest and `rules.json` it loaded. After pulling a change to
  `extension/`, reload it in `chrome://extensions`.
- Checked in headless Chromium for Testing with the real Vimium
  (`scripts/verify-extension.sh`, `scripts/verify-vimium.sh`). The header
  rewrite and the page script's ordering are Chromium behaviour, not a
  documented contract; a Chrome update can break them, and the checks are how
  that shows.

Cached response rewrites use priority 1, below the passthrough allow at 2.
Otherwise cached PDFs with the marker become plain text while page.js skips them.

Passthrough fix verification (2026-11-16): a scratch headless Chromium 1243
loaded the installed static allow rules and a cached rewrite. Priority 3 returned
text/plain; priority 1 returned application/pdf for the same marked URL.

Reload the unpacked extension to activate the changed service worker.
