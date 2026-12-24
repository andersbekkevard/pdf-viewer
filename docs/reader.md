# The reader

The reader shows a PDF as PDFium page rasters under a transparent text layer.
It is built on demand from the PDF itself; nothing is converted ahead of time.
[ADR 0014](adr/0014-reader-pdfium-rasters-transparent-text.md) records why it
replaced pdf2htmlEX's converted HTML, and [ADR 0015](adr/0015-retire-pdf2htmlex.md)
the retirement of that engine. The reader is the only way a document is shown.

## Opening a document

| Route | What it does |
|---|---|
| `POST /extension/stream` | Stores Chrome's original inline PDF response and returns the reader at the source address. |
| `POST /extension/landing` | Tries the requested page from bounded in-memory sections. Never stores a PDF, reading state or visit. |
| `POST /extension/locate` | Resolves a local file or compatibility open. With a viewport, includes the reading state, landing shell and predicted image address when available. |
| `POST /extension/revisit` | The same answer for a web PDF whose response headers name the revision already stored; `{}` otherwise ([in-place.md](in-place.md)). |
| `POST /extension/wake` | A tab is on its way to a PDF: idle workers page their memory back in. |
| `GET /read?path=<file>` | Registers the local PDF under its content hash and redirects to `/r/<hash>/`. The file is read in place. |
| `GET /read?url=<url>`, `GET /read-raw?<url>` | Downloads the PDF once into `<hash>/_source/`, registers it and redirects. |
| `GET /r/<hash>/<slug>` | The same shell at its titled address. The shell replaces `/r/<hash>/` (and the `_open` query) in the address bar with `/r/<hash>/<slug>`, the document title in lower-case hyphenated words (`reader.slug`); any slug serves the shell, so an address survives a rename. |
| `GET /r/<hash>/icon` | The tab icon: a 64 px square cut from the centre of the first figure in the first four pages (PNG, `pdfium_doc.figure_icon`, cached as `<hash>/reader/icon-v<N>.png`), else a monogram of the title's first letter on a colour taken from the hash (SVG). A figure is a cluster of touching images, forms and paths, at least 20 % of the page wide and 4 % of its area, not dense with text. |
| `GET /download?hash=<hash>` | Downloads the PDF revision backing the reader as an attachment, using the library name with a `.pdf` extension. No refetch or conversion. |
| `GET /r/<hash>/` | The reader shell (HTML). Served from `<hash>/reader/shell.html` once all text has been extracted; before that, built per request with text for a few pages (see [Loading](#loading)). |
| `GET /r/<hash>/text/<k>.json` | Text range `k`: `{"first": 32k+1, "pages": [markup, …], "ocr": [page, …]}`, each page's `.t` lines and links. Cached under `<hash>/reader/text/<k>.json`. |
| `GET /r/<hash>/p/<page>/<width>.png` | Lossless PDFium page image at the requested device width, subject to the full-image limit (see [Rasters](#rasters)). |
| `GET /r/<hash>/p/<page>/<width>/tile/<column>/<row>.png` | One lossless 1024 × 1024 device-pixel tile (smaller at the page edge) at the requested full-page width. Column and row start at zero. |
| `GET /r/<hash>/p/<page>/<width>.jpg` | JPEG for consumers that explicitly request it. |
| `GET /r/<hash>/ocr?pages=1-4&wait=20` | Recognized text of scanned pages as `.t ocr` markup, per page `done`, `pending`, `failed`, `none` or `unavailable`. See "Scanned pages". |

`/view` and `/view-raw` are aliases of `/read` and `/read-raw`.

An entry's name and source live in `<hash>/entry.json`; entries written by the
retired conversion scripts keep theirs in `mappings.tsv`, and
`CacheCatalog.mappings()` merges both ([cache.md](cache.md)).

## Sign-in-gated sources

For inline PDFs on Chrome 151+ the [in-place handler](in-place.md) consumes
the original signed-in response once. Attachment downloads stay with the
browser. The protocol below covers compatibility opens and explicit requests
such as the Raycast command in `scripts/open-in-reader.sh`.

The daemon's own download carries no cookies, so a host behind a sign-in
answers it with a sign-in page. With extension 0.4.0 or later such a URL still
goes from the link straight to the reader, with no browser PDF viewer in
between:

1. A redirect rule sends the tab to `/view-raw?<url>`. The daemon has no
   source for it and holds the response open.
2. The extension's service worker sees the same request (`webRequest`,
   observe-only, main frame), which also wakes it if it was suspended, and asks
   `POST /extension/open {"url": ...}` whether the daemon wants the browser's
   bytes.
3. For a host recorded in `_gated_hosts.json` the daemon wants them at once.
   For any other host it first tries its own download; a PDF from that opens
   the reader as before and the extension is told no.
4. A yes claims the open. The worker fetches exactly the URL its tab is
   navigating to, with `credentials: 'include'`, checks that the bytes start
   with `%PDF`, and streams them to `PUT /extension/open/<id>?offset=<n>` in
   4 MB pieces as they arrive, the last with `&done=1`. Neither side holds the
   whole file: a worker that buffered 300 MB was killed by Chromium
   mid-upload. The daemon appends the pieces to a temporary file in
   `_source/`, moves it into place as `_source/<name>.pdf`, registers the
   entry, records the host as gated when its own download had failed, and
   answers the held request with a 307 to `/r/<hash>/`.
5. A transfer still running after 2 s gets a holding page instead (a
   no-store page at the same `/view-raw` URL, with a link to the original).
   It long-polls `GET /extension/open/<id>` and replaces itself with the
   reader, or with the fallback below.

Every failure ends on the original URL with the passthrough marker, which the
static allow rule lets through: a sign-in page (expired session) or other
HTML, an HTTP error, a fetch error, a gap in the pieces or an upload that
makes no progress for 60 s lead to the site's own page, and a PDF the daemon
could not store opens in the browser's viewer. An open nobody claims within 1 s (an extension before 0.4.0, or none)
falls back to the older relay: the browser's viewer first, then the extension
hands the tab's bytes over and the tab swaps to the reader. The daemon waits
for a claim only while an extension long-polls with `open=1`; otherwise it
falls back at once.

The extension fetches only a URL its own tab is navigating to, and the daemon
accepts bytes only for an open it is holding. The claim is a JSON `POST` and
the upload a `PUT`, which a web page cannot send to the daemon cross-origin.
The session cookies stay in the browser; the daemon, bound to 127.0.0.1, sees
only the PDF bytes.

A reopen of the same host and path is served from the stored source without
contacting the host. The daemon does not check whether the host's PDF has
changed since: rasters and text are cached under the URL's hash, so a
refreshed source would need a new entry identity.

While the daemon is unreachable the worker installs a session rule that allows
every main-frame request ahead of the redirect rules, so PDFs open in the
browser's viewer instead of a connection-error page. A tab sent to the dead
port before the worker noticed is put back on its original URL. The rule is
removed as soon as `/healthz` answers again.

`scripts/verify-extension.sh` measures the time from navigation start to the
first page raster for these opens against a scratch origin that imposes a
round-trip delay and a bandwidth limit (`PDFV_VERIFY_RTT_MS`,
`PDFV_VERIFY_MBPS`).

## Modules

- `daemon/pdfium_doc.py`: every PDFium call. Page sizes, outline, metadata,
  text lines, link annotations and rendering, as plain functions of a PDF path.
  PDFium is not thread-safe, so these only run in worker processes.
- `daemon/reader.py`: the shell markup, the worker pool, and the cache of
  shells, text ranges and rasters (rasters are evicted least-recently-used
  as soon as they exceed `PDF_VIEWER_RASTER_CACHE_MB`, default 1500).
- `daemon/sources.py`: downloading a remote PDF.
- `daemon/ocr.py` and `daemon/ocr_vision.swift`: recognition of scanned
  pages (see "Scanned pages").
- Overlay: `overlay-document.js` (raster lifecycle and geometry),
  `overlay-readertext.js` (progressive PDFium text),
  `overlay-textfit.js` (text fitting), `overlay-links.js` (link clicks),
  `overlay-drag.js` (where a drag ends beside the text),
  `overlay-ocr.js` (recognized text for scanned pages). The
  other overlay modules do not know which engine built the page.

## Loading

On macOS, each worker asks PDFium for a standard font on an empty document
at startup. This initializes the system font lookup that a publisher's
margin stamp can require even on a page whose body fonts are embedded.
No user PDF is opened for this step.

In place, the opening shell contains every page frame but only the landing
page's text, including on a warm reopen. The daemon starts the raster, title,
outline and first text requests together. After the title and outline arrive
it waits at most 50 ms more for the landing text. The first full text
range starts after the shell's text decision, so it cannot take a worker
away from the page the user is waiting for. A slow page is retried through
ordinary text ranges. This small shell never replaces the complete cached file.

On a [large arXiv open](in-place.md#reading-a-large-arxiv-paper-during-transfer),
the worker reads a temporary, seekable view of the supplied sections.
Any unexpected read into a gap invalidates the entire attempt, even if
PDFium returns a page. A partial decode can otherwise silently lose a
font or illustration. The normal document cache never contains this view.
The daemon normally accepts at most 4 MiB across a prefix, tail and
scattered sections. There are two exceptions for images near the front.
A jump into a 4 to 8 MiB file can use up to 6 MiB of prefix with only a
tail, up to 7 MiB combined. A first page in a file of at least 8 MiB can
use a 4 MiB prefix when all extra sections fit in the final MiB, up to
5 MiB combined. The original response supplies the first MiB. For a
cover image the handler can join a later range to that prefix and
verify it against the complete response. A jump always uses the original
for the entire prefix. The outgoing lossless image has its own 4 MiB
budget. A compressed illustration
that fits inside a short prefix can produce a large image at screen resolution.

Clients that can correct empty frames request `deferSizes`. PDFium reads
the actual page count and exact dimensions of the first and requested
pages. The first width determines auto-fit. Empty frames use the first
page's size until the complete response supplies their dimensions. The
temporary shell leaves them ungrouped so the overlay can correct each
one independently while preserving the point in view. The permanent
shell retains its normal grouping and markup.

With `deferSizes` and `deferOutline`, a gap encountered while resolving
bookmarks on page one allows a single retry in a new PDFium document.
The retry omits only the outline. Every font, text and raster read still
uses the same checks. If the page also needs data, `need` identifies
the first missing page byte and `outlineNeed` is a separate range hint.
If the page succeeds without the outline, `outlinePending` tells the
extension to mark the sidebar busy. The complete shell supplies the
outline once, alongside the final page dimensions. The document model
invalidates its cached entries before dispatching `pdf2html-outline-ready`.
Navigation, the sidebar and quick open then use the complete entries,
including in an already open finder.

Only a client supporting a separate reading preview may request
`previewFigures`. For an image of at least 4 MiB, the worker can defer
an exact payload read after checking its directly declared image type,
length and stream boundaries. It never fills a gap with synthetic bytes.
If PDFium still returns selectable text, the worker flags the image as
`figuresPending`. The overlay shows a temporary lossless bitmap at device
resolution with “Loading figures…”. This preview never counts as ready.

For a first page in a 12–64 MiB paper, `finishFigures` lets the daemon
issue a single-use ticket for the remaining bytes before a known section.
That section must start beyond 8 MiB, at or before 32 MiB, with at least
3 MiB of the original download still to follow. Up to three tickets can
be live. Each expires after 20 seconds. `POST /extension/figure` accepts
only consecutive chunks of up to 4 MiB for the same source and ticket.
The worker maps a private temporary file containing the prefix and opens
a fresh PDFium document with the other sections. Any missing read now
disqualifies the image. A successful image can satisfy only the matching
first-page request at its original width. The full file still supplies
the permanent raster cache, and is the fallback on any failure.

Pages containing many colour-managed images can use up to three workers.
Each renders at the original full-page transform in its own private document,
skipping only images entirely outside its rows. Splits require a scanline
free of images. Both workers draw that shared row, and the reader checks that
their pixels agree before joining the bands and encoding the lossless PNG.
Unsplit pages use the ordinary raster encoder.

The daemon's own reader opens as follows.

1. The first request for `/r/<hash>/` gets every page frame (sizes come from
   PDFium in milliseconds), the outline, and any text ranges already cached.
   Uncached text never blocks this response or the first raster.
2. `overlay-readertext.js` fetches the other ranges, four at a time: first
   any range with a page on screen (also beyond those four), then ranges a
   caller waits for, then outward from the current page, forward first. A
   jump or resume therefore gets its page's text within one range request.
3. Each response is appended to the pages' `.pc`, which leaves the scroll
   position alone: frames carry their size inline and text is absolutely
   positioned. `overlay-textfit.js` fits visible lines immediately and works
   through the remaining lines when idle.
4. When the last range is cached the daemon writes `shell.html`, and later
   opens get the complete shell in one response, as before.

The four regular requests leave room for one extra visible range and a
page image. Increasing that limit to five can stall a second jump behind
text from the first destination. The scheduling test holds the initial
ranges open through two jumps.

On a cold open, up to four text ranges start with the shell. A real range
request advances that window by one range. Subsequent reads share the
same work. The daemon extracts a range in tasks
of 8 pages spread over its workers. Page renders and shell work run before
text ranges: the worker pool never holds more tasks than it has workers, and
a queue in front of it orders urgent tasks first. A range that lost a page to
a crashed worker is redone page by page; a page that crashes again is served
without text and the range is not cached, so a later open retries it.

Until the text has arrived, native find and `/` search see only the pages
that have it. Command-K scans in reading order, starting with the first
visible page. At a missing range it requests that range and resumes at the
same page. A later match cannot win just because its range arrived sooner.
The search field shows progress and stays editable, and Escape, a changed
query or loss of focus cancels the jump. Browser matching for transformed
text needs all ranges before wraparound. `:yank` waits for the pages it
copies, and names a page whose
text could not be loaded instead of leaving it out silently.

## Units

Everything the daemon emits is in **page px**: origin at the page's top-left
corner, 1 PDF point = 1 px, page rotation and crop box already applied. A `.pf`
frame is that many CSS px wide and high. The overlay's zoom is CSS `zoom` on the
frame (ADR 0012), so page px stay valid inside a page at any zoom.

## DOM contract

The shell keeps the element names pdf2htmlEX's output had (`#page-container`,
`.pf`, `.pc`, `img.bi`, `.t`, `#sidebar`, `#outline`); the overlay was written
against them. Page ids are hexadecimal (`#pf1`, `#pfa`, …). The root carries
`data-pdf2html-representation="raster-v1"`, which the overlay's CSS selects on.

```html
<div id="sidebar"><div id="outline">
  <ul><li><a class="l" href="#pf1d" data-reader-dest='[29,"XYZ",70.9,70.9,null]'>Title</a></li></ul>
</div></div>
<div id="page-container">
  <div id="pf1" class="pf" data-page-no="1" style="width:595.28px;height:841.89px">
    <div class="pc">
      <img class="bi" alt="" data-pdf2html-src="/r/<hash>/p/1/1191.png" data-reader-raster="/r/<hash>/p/1/"
           data-reader-max-width="5825" data-reader-page-size="595.28 841.89">
      <div class="t" style="left:87.5px;top:78.3px;font-size:11.6px" data-w="419.6">one line of text<br></div>
      <div class="t" style="…"><span data-w="13.2">9.3</span><span class="g" style="padding-left:10.7px"> </span><span data-w="170.4">A heading</span><br></div>
      <a class="l" href="#pfb" style="left:…;top:…;width:…;height:…" data-reader-dest='[11,"XYZ",108,436.9,null]'></a>
    </div>
  </div>
</div>
```

- **Page ids** are hexadecimal. For example, `#pf1d` is page 29.
- **Long documents.** From 128 pages, each `.pdf2html-pages` wrapper holds
  up to eight consecutive pages of the same size. It reserves the width and
  height of those sheets and their gaps at the current scale. The pages
  themselves still own CSS zoom. Chrome can skip whole offscreen groups
  during a resize while retaining their searchable text. Visible groups
  and mounted pages become directly clickable, including on the first
  frame of a jump. The document model searches group rectangles first,
  then page rectangles, and never saves scroll coordinates between reads.
- **Text still loading.** A shell served before all text exists has
  `data-reader-text="loading"`, `data-reader-text-src="/r/<hash>/text/"` and
  `data-reader-text-range="32"` on the root, and `data-reader-pending` on each
  `.pf` without text; that frame's `.pc` holds only the `img.bi`. When a range
  arrives its markup is appended after the image, so a loaded page has exactly
  the complete shell's markup, and `pdf2html-text-ready` (`detail.pages`, page
  numbers) is dispatched on `document`. The root becomes
  `data-reader-text="complete"` when no range is outstanding. The complete
  shell carries `data-reader-text="complete"` and has no pending frames.
- **`img.bi`** has no `src` in the markup (its `data-pdf2html-src` is a
  fallback the reader does not use). The raster lifecycle in
  `overlay-document.js` asks for `data-reader-raster` +
  `<device width>.png` or renders only the visible tiles for oversized pages.
  The requested width rounds up from CSS width × zoom × device pixel ratio.
- **`.t`** is one line of text, transparent, positioned by its top-left corner.
  Its `font-size` is the line's height on the page. A line is one element so
  that it is one run for native find; a `<br>` ends it so that a copied
  selection has line breaks.
- **Highlights.** Text and spans inherit their selection, native find and
  custom highlight styles from `#page-container`. Keep the foreground
  transparent so that only the tint paints over the PDF. A universal
  highlight selector can force Blink to compute several extra styles
  for every line and span during a full-document scan.
- **Segments.** A line with a wide horizontal gap (table columns, a heading and
  its page number) is split into `<span data-w>` segments separated by a
  `span.g` whose `padding-left` is the gap. `.g` has `font-size: 0`, so its
  space is in the text but takes no room. A line without such a gap carries
  `data-w` itself.
- **`data-w`** is the width the segment occupies on the page. The browser lays
  the text out in a fallback font; `overlay-textfit.js` measures it on a canvas
  and sets the `letter-spacing` that makes it exactly `data-w` wide. That is
  what puts selection and find highlights over the inked glyphs. Fit the
  visible pages on load, as text arrives and as pages come into view.
  Inserting absolutely positioned text leaves the visible page identities
  valid until a scroll, jump, zoom or resize.
- **Slanted text** has `transform: rotate(…)` about its top-left corner, at
  the angle of its baseline on the page. PDFium looks for words and line ends
  along the horizontal, so slanted characters are turned level first and the
  gaps between them decide (`pdfium_doc._turned_lines`). A baseline within one
  degree of level is read as level: scans lie a little askew. Lines more than
  ten degrees off carry the class `turned`. They lie under the level text, and
  a drag that starts on level text takes them out of the page until release
  (`overlay-scrolloff.js`): a watermark or an axis label sits far away in the
  document's order, and Chromium measures the distance to a turned line as if
  it were level. Upright letters over one another, such as a sum sign with its
  limit, do not carry it.
- **A row that goes on.** PDFium ends a line where the text drops back from a
  footnote mark or an exponent. A line that goes on at the same height, right
  where the last one ended, is joined to it (`_join_rows`).
- **Right-to-left** lines carry `dir="rtl"` and are fitted as one segment.
- **Destinations.** `data-reader-dest='[page,"XYZ",x,y,null]'` names a point
  in the target page's px. Outline entries and internal links both use it;
  navigation lands that point 8 px below the viewport top. The point comes
  from the PDF's own destination, whichever kind it is (`/XYZ`, or the top of
  `/FitH`, `/FitBH` and `/FitR`), through the page's crop box and rotation.
- **Links** are empty anchors above the text. External links are limited to
  `http`, `https` and `mailto`. A press that starts on text makes links ignore
  the pointer until release, so a selection can cross a link.

## Cold text processing

Each text worker reads geometry only for the pages in its batch. The hot
character loop can run as a compiled version of `pdfium_doc.py` using the
same PDFium wheel, character boxes and line-grouping code. Function pointers
let the compiled loop read character geometry, font and title information
without per-character Python calls. Lines outside the upright ASCII fast
path retain the full scanner. The parity check compares every line and link
with the Python implementation, including mixed fonts and rotated pages.

`uv sync --directory daemon` builds the optional text module with the
system C compiler. The daemon's `/healthz` reports `native_text`. When
the module is missing or out of date, the worker uses the Python loop.
After editing the text implementation, rebuild with
`uv sync --directory daemon --reinstall-package daemon`. For comparison,
`PDF_VIEWER_PYTHON_TEXT=1` selects the Python loop even with a current build.

## Rasters

A page normally uses one lossless PDFium image at its display resolution.
The daemon limits a full image to 6000 px wide and 48 megapixels. The
reader switches to 1024 px tiles at 16 megapixels or the width limit,
whichever comes first. Only the visible tiles need full resolution. The
overlay (`mountReaderRasters` in `overlay-document.js`) uses three
intersection observers on `#page-container`:

| Band | Margin around the viewport | The page |
|---|---|---|
| visible | none | is fetched first |
| near | 100% of container width above and below | is fetched at the current width |
| kept | 300% of container width above and below | keeps what it has; nothing new is fetched |
| beyond | | holds the placeholder (released), so decoded rasters stay bounded |

The vertical percentage margins are relative to the container **width**, as
IntersectionObserver specifies. At 1300 px wide the near and kept margins
are 1300 and 3900 px. Text stays in layout on
every page for native find; only raster ownership changes.

- **First raster.** The overlay keeps `pdfv_vp=<container width>x<pixel
  ratio>` as a cookie (`overlay.js`). From it, the saved page and the zoom,
  the shell request (`/r/<hash>/`) works out the URL the overlay will ask
  for first, exactly as `wantedWidth` in `overlay-document.js` computes it
  (`Math.ceil(cssWidth × (zoom × ratio))`, `.png`), starts that render
  and sends `Link: <…>; rel=preload; as=image`, so the browser's preloaded
  response is the one the page's image uses. At mount the pages on screen
  are found by bisection and asked for at once, a frame before the
  observers report.
  For a saved size that requires tiles the daemon preloads the same small
  overview as `queueCover`. The overlay checks the actual viewport and
  waits for images to decode before painting them.
- **Oversized pages.** The overlay renders the visible device-pixel tiles
  and releases them as the viewport moves. Tile rendering crops PDFium's
  output at device-pixel boundaries without allocating a full-page bitmap.
  On embedded pages, a zoom can fetch the next tile while Chrome decodes
  the last one. All visible tiles must pass the same checks before the swap.
- **Placeholder, never no source.** A page without a raster holds a 1 px
  transparent GIF. Chromium can give an image that receives its source
  while its page is still content-visibility-skipped no layout box when the
  page comes back on screen a frame later: the raster is loaded and decoded
  but the page stays white, and waiting does not clear it. Removing `src`
  to release a raster led there (returning to a pin, history back after a
  far jump, `raster-no-box` in the scorecard). Going from one image to
  another does not. `verify-overlay.cjs`, group `paint`, checks it.

- **Long documents.** A group observer attaches the three page observers
  only for groups within a 400% margin, beyond the keep band. The page
  counter uses the visible run of frames directly after a scroll or zoom.
- **Order and cap.** At most three raster requests are in flight. Pages on
  screen go first, then outward from them; a page on screen never waits
  behind a prefetch (one is cancelled to make room). A far jump through
  `scrollToPage`/`scrollToPagePoint` asks for the target before the
  observers have reported.
- **Zoom and display changes.** The current images stay on screen until
  the replacement viewport has decoded and passed its dimension checks.
  Recheck coverage before swapping, since the reader can scroll while
  images load. A relative key step takes effect immediately if every new
  page already has pixels. The previous image can scale briefly until the
  exact replacement is ready. If decoding fails, restore the previous view.
  Repeated key events within 180 ms can defer new work by up to 64 ms.
  Releasing the key flushes the last step. As soon as a key step shows, the
  next step in the same direction is decoded in a spare request slot.
  If a resize supersedes a pending `⌘0`, the new fit inherits the request to save automatic zoom.
  Resizing alone leaves the saved preference untouched.
- **Trackpad.** Chrome sends a pinch as cancelable pixel-mode Ctrl+wheel.
  Chromium [encodes the pinch as a logarithmic distance](https://github.com/chromium/chromium/blob/main/components/input/touchpad_pinch_event_queue.cc#L35-L41)
  and [divides by the current device pixel ratio](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/core/events/wheel_event.cc#L100-L104).
  The reader reverses both steps on each event. A large, whole-pixel
  Ctrl+wheel delta above 80 device pixels is treated as a mouse notch.
  The two inputs have no separate device identifier in this event.
  The reader changes the same page zoom as the keyboard, once per frame,
  retaining the point under the pointer. It splits coalesced magnification
  above 4.5% across frames. After 32 ms of quiet the reader requests the
  final pixels and saves the zoom. Ordinary scrolling and panning remain
  native. If the browser has already magnified the visual viewport, the
  controls follow that viewport and the tile threshold drops to eight
  megapixels. Changing displays also refreshes the image density.
- **Fractional displays.** At 1.5 device pixels per screen pixel, an odd
  page position can put a bitmap halfway between device pixels. The
  reader aligns the image in the scrolling layer before the browser
  applies the scroll. It applies the same correction to all tiles. A
  resize or sidebar shift can move the paper without changing its size,
  so the reader realigns the loaded images even when no download is due.
  Ordinary scrolling leaves the correction in place.
- **Moving between tiles.** The previous full page stays under the tiles
  while new ones decode. When reopening at high zoom or reaching a new
  tiled page, the reader fetches an overview of at most two megapixels
  in the same queue. It uses the same image cache and never counts as
  a ready tile. This lets the paper move before the exact pixels arrive.
- **Prepared images.** After a pause the reader can prepare both adjacent
  keyboard steps. A page jump can prepare one larger step, limited to
  eight million pixels. The last four full images left by a jump or a
  zoom can be reused, up to 16 million pixels. Prepared and recent images
  share a ceiling of 24 million pixels. They use the same three request
  slots as visible images and are discarded when the tab is hidden.
  A page number or match in a command can hint a destination while the
  input is open. An actual jump takes priority over speculative requests.
- **Cancellation.** Dropping an `Image`'s source aborts its request. The
  daemon serves rasters from an async route that notices the disconnect,
  and a render still waiting in the worker queue for a request that went
  away is dropped (`Reader.raster_release`) when its last client leaves.
  Disconnecting one client preserves the result for the others. A render already running
  finishes and is cached. Blob URLs supplied by the extension are revoked
  on replacement, release, cancellation and failed decode.
- **Format.** The reader requests lossless PNG for full pages and tiles.
  The worker reads the red, green and blue channels directly from the
  PDFium bitmap. Full-page rows reserve a padding byte for the next
  PNG filter, while cropped tiles use batches of 64 rows. PNG filter 0
  avoids a second full-page allocation. On hosts with at least eight
  logical CPUs, full-page buffers of 6 MB or more are deflated as three
  strips in one PNG stream. Two helper threads read only the finished
  pixels. PDFium stays on its worker's main thread. The worker waits
  for both helpers before freeing the bitmap. A fresh image up to 1 MB can
  use the worker's encoded bytes after cache publication. Range requests
  and cache hits still use the file. Highlights and
  selection remain browser overlays over the PDFium pixels.
- **States.** `data-pdf2html-raster-state` on the `.pf`: `ready` (the raster
  at the current width is shown), `loading`, `error` (retried when the page
  comes near again), `unloaded`.
- **Workers.** Background work (text ranges, OCR preparation) never takes
  the last free worker, so a raster asked for while a book's text is being
  extracted, on every first open, starts at once. A worker ends when its daemon
  does, also when that was killed.
- **Idle workers.** macOS compresses or swaps out a worker that has been idle
  for a while, and the first page then waits for its memory to come back.
  After five minutes without work, a web request that looks like a PDF makes
  every worker draw a small built-in page (`pdfium_doc.wake`) while the tab
  still waits for its response. Awake workers are left alone: the drawing
  could hold up a page that is ready at once.
- **Disk.** The daemon counts the raster cache once and then per write, and
  evicts least-recently-used rasters to 80 % of `PDF_VIEWER_RASTER_CACHE_MB`
  as soon as a write takes it over.

The [2026-11-12 performance follow-up](../bench/perf/RESULTS-2026-11-12.md)
records generated-document zoom timings and memory experiments. Smaller raster
bands and local blob fetching did not reliably reduce footprint and were
reverted; the percentage margins above remain unchanged.

## Scanned pages

A scanned page has no text objects, so PDFium gives it no text layer. The
reader recognizes such pages on this Mac with Apple's Vision framework and
delivers the text afterwards, in the same line format, so selection, copy,
find and Vimium work on them. Nothing leaves the machine.

**Which pages.** `ocr.needs_ocr`: images cover at least half the page and its
PDFium text (segment width × line height, summed) covers less than 1.5 % of
it. A library stamp or page number over a scan does not count as a text
layer; a producer's invisible OCR layer (render mode 3) does, because PDFium
returns that text, so such pages are left alone. Pages with no images (blank
pages, text drawn as outlines) are not recognized. The shell marks recognized
pages `data-reader-ocr="pending"` on the `.pf`. The decision is made only
when that page's PDFium range is extracted. Range caches store the decision;
range responses name scanned pages in `ocr` (1-based), and the overlay marks
them before announcing text ready. The initial response and complete cached
shell derive their markers from the same range metadata. Image coverage is
looked up only for pages that fail the text half of the rule, so born-digital
documents pay nothing.

**How.** `daemon/ocr_vision.swift` is compiled once with `swiftc` into
`~/Library/Caches/pdf_viewer/ocr-tool/pdfv-ocr-<source hash>`
(`PDF_VIEWER_OCR_TOOL_DIR` overrides) and runs as a child process per page:
`VNRecognizeTextRequest`, accurate, language correction on, automatic
language detection (revision 3 reads Norwegian Bokmål and Nynorsk). The page
is rendered in a PDFium worker as a grayscale PNG at 2 px per point, at least
1600 and at most 2600 px wide, 16 MP at most; accuracy was flat from 1.5 to
4 px per point on clean renders. Vision's line and per-word boxes are mapped
to page px, each word's box is shared among its characters along the
direction the text runs, and `pdfium_doc._build_line` groups them, so a wide
gap inside a recognized line becomes segments exactly as for PDFium text and
a skewed baseline breaks into steps. Vision reads text in all four
orientations itself; its corner points give each line's `dir`. Lines below
confidence 0.3 and lines lying on the page's own PDFium text are dropped.
Recognized lines carry the marker class `ocr` (`<div class="t ocr" …>`) and
are otherwise identical to other lines.

**When.** The shell is served without waiting. `overlay-ocr.js` waits for the
visible rasters, then asks `GET /r/<hash>/ocr?pages=…&wait=…` for the visible
pages and then the nearest ones; it inserts the returned lines before the
page's links, has `overlay-textfit.js` fit the page, and marks it `done`. Each request queues newly discovered scanned pages at background priority
(utility QoS, two pages at a time, `PDF_VIEWER_OCR_WORKERS`); pages asked for
with a wait move to the front. Already queued work finishes even after the
tab closes. A small status pill (bottom right) shows while a visible page is
being recognized or the document is incomplete, and when a visible page is a
scan that cannot be recognized.

**Where results live.** `<hash>/reader/ocr/v<OCR_VERSION>/<page>.json`,
written once per page and never redone while `OCR_VERSION` (in `ocr.py`)
stays the same and the source path, mtime, size and TEXT_LAYER_VERSION match;
bump OCR_VERSION when recognition or line building changes. A page
that fails is reported `failed` and not retried until the daemon restarts.

**Limits.** About 0.6 s per page on this Mac (median over 122 scanned corpus
pages, render included; the very first Vision call after boot took 12 s while
its models loaded). Native find sees a page only once its text is in the DOM,
so a long scanned book is fully findable after its background pass. Highlights
follow a skewed line in steps, not along the slope. Handwriting is recognized
roughly. Table columns usually come back as separate lines. Without macOS,
`swiftc` (Xcode Command Line Tools) or with `PDF_VIEWER_OCR=off`, nothing is
recognized and the pages behave as before, apart from the status pill.

**Delivery and completion.** OCR retains its separate endpoint because recognition
is much slower than PDFium extraction and has independent per-page progress.
Progressive ranges and `readerText.whenLoaded` settle on PDFium extraction alone;
`data-reader-text="complete"` never waits for OCR. The OCR module discovers
markers both at mount and on each range insertion, adds lines before links,
and refits them. Yank waits for PDFium ranges, copies the text currently
available, and reports how many scanned pages in its scope are still being
read. It never waits for recognition. The status pill stays below the toast
and uses the same theme tokens.

PDFium work runs in priority order: visible rasters/shell work, text ranges,
then OCR raster preparation. Vision runs in bounded child processes outside
that pool. Entry deletion forgets queued OCR before removing files; a running
recognition may finish, but its final write is locked against deletion and
cannot recreate the entry.

## Rules for overlay code

- Text in a reader page must never get a colour: the raster already shows every
  glyph, and a coloured `.t` would draw fallback-font glyphs on top. Selection,
  search hits and finger hints tint the raster with a background instead (see
  the `raster-v1` block in `overlay.css`).
- Do not read text geometry from `.t` rects before `overlay-textfit.js` has
  fitted the page; use `data-w` and the element's `left`/`top` if you need it
  earlier.
- Code that reads text from the DOM must allow for pages that have none yet
  (`documentModel.isTextPending`), or wait for them with
  `readerText.whenLoaded(from, to)` as `:yank` does.
- Derived files under `<hash>/reader/` can be deleted at any time. Bump
  `SHELL_VERSION` in `daemon/reader.py` when the markup changes and
  `TEXT_LAYER_VERSION` in `daemon/pdfium_doc.py` when the text model changes;
  either rebuilds cached shells and text ranges. Bump `RASTER_VERSION` in
  `daemon/reader.py` when the same page would be drawn differently. Both are also invalidated by
  a change of the source file's mtime or size; the shell also by the title.

## Measuring it

`bench/reader/` scores the reader against PDFium over the local corpus: opens,
page count, visual difference, copy exactness, find recall and highlight
alignment. See its README.

## Local files and live reload

Local opens capture a stable parsed snapshot; the reader never renders a half-written
original. Tabs poll `/local-file/check` every 0.5 seconds (a stat, no filesystem
watcher). A new stamp over the same bytes (the file was opened in another app,
tagged or saved again unchanged) is not a new version: the daemon compares the
content hash and the tab carries on with the new stamp. Changed bytes must keep
one stamp across two polls before a validated `/read` open. Current position, marks and zoom are saved before transferring to the new
hash and replacing the tab's URL. Invalid/incomplete saves and missing files leave
the last good view intact and retry. Page numbers clamp when the document shrinks.
No focus calls or new keyboard handlers are installed. Polling aborts on pagehide,
resumes on pageshow, and stops entirely when the tab closes. `:livereload off`
disables it globally for that browser origin; default is on.

The extension reports Chrome's `isAllowedFileSchemeAccess` at worker start and on
its sync alarm. `/healthz` exposes `file_scheme_access` (null until reported) and
`file_access_hint`; the library shows that hint when permission is off. Switch on
**Allow access to file URLs** in the extension settings for automatic file opens.
A disabled symlink alias is kept as a file URL via the extension navigation signal,
since Chromium blocks ordinary HTTP-to-file redirects.

### Local lifecycle verification (generated PDFs, November 2026)

Baseline `96d81f4`, isolated daemon on port 7444: a reportlab 4-page file
rewritten at the same path as 2 pages retained the same hash and state; an
already-open tab still had 4 page frames after four seconds. No automatic
revision cleanup occurred, and the old entry remained after opening the changed
bytes under a renamed path. Thus same-path state was not lost: identity was
stale. Renamed changed content got a new hash with no continuity. Both raw-file
and query opens reached the same entry. A disabled symlink returned
`application/pdf` at the HTTP raw-file route, losing its file URL. After source
deletion, a fresh request to its reader returned 404. A truncated rewrite returned
502. Unicode names and a roughly 400-character nested path opened with HTTP 200.
Baseline load averages were 43.35/21.74/11.43 (initial route probe) and
21.92/21.21/14.64 (browser probe); these are correctness checks, not benchmarks.

After the change, headless Chromium on the same generated 4→2-page scenario
retained the tab during an incomplete save and reloaded a complete replacement
in 4.95–5.13 seconds, clamping position and marks to page 2. Preference off/on,
zero page errors, and no further polling after tab close passed. Exact proof:

```
source scripts/lib/playwright.sh
resolve_playwright
NODE_PATH="$PW_NODE_PATH" node daemon/tests/verify_local_reload.cjs
uv run --directory daemon python -m unittest discover -s tests
scripts/verify-extension.sh
scripts/verify-vimium.sh --engine reader
```

The local proof requires an already-running scratch reader on port 7444 (override
with `PDFV_TEST_BASE`), never the personal daemon. The extension harness passed
all 9 checks and the real-Vimium harness all 49 checks. The owner's real
extension profile was not touched.

## Selection and reading order verification

The text layer remains native selectable text, including the offscreen lines
needed by browser find. `scripts/verify-overlay.sh --only selection`
generates single/two/three-column pages, captions, a footnote, a rotated stamp,
a table, a line-end hyphen and Hebrew text. Mouse drags use trusted Chromium
input; clear a previous selection before each drag, since pressing within it
can start native drag-and-drop instead of a fresh selection. The tests also
check double/triple click, page-spanning selection and native clipboard copy.
The existing real-Vimium harness checks `j`/`k` across pages and `j` across a
column and a figure. A passing fixture does not establish all PDF producers.

Caret-follow lives in `overlay-scrolloff.js`. It follows **changes to the
focus endpoint**, not repeated `selectionchange` notifications for the same
native-find result. Search Enter/n/N still deliberately promote a match and
scroll under the search module's existing suppression. `window.find` followed
by scrolling, Enter and a repeated selection event is covered headlessly;
the real browser Cmd-F bar and its Enter handling remain a manual check.

`PDF_VIEWER_GEOMETRIC_TEXT_ORDER=1` enables an **experimental** page-local
XY ordering pass in `pdfium_doc.reading_order`. It is off by default, and it
stays off. Horizontal empty bands split headings, captions and footnotes from
the body; persistent x gutters split columns; upright lines in a separated
group then sort top to bottom. Overlapping groups keep stream order, rotated
lines follow the upright body, and a page with RTL text keeps its original
order. Segments, characters and hyphens are unchanged. A row that is one line
with several segments stays one row.

The default text layer is PDFium content order. Copied text on the scorecard
is compared with that same order, so any reorder lowers copy similarity on
the pages it touches even when the new order is the one a person would read.
The XY pass did that on 30 of 63 scorecard documents and added a
copy-mismatch on 19. Find recall and highlight IoU did not move. A follow-up
looked for a narrower rule that would reorder only a page with two obvious
columns and would leave every other page, and every line's own characters,
alone. On 3033 pages from 53 of the scorecard documents that rule matches 6
pages, and those 6 are already left-column then right-column, so it would
change nothing. The pages the XY pass actually reordered are sparse pages,
rotated lines and unbalanced side groups, which is where copy similarity
fell. Details and counts are in `docs/reader-text-selection-report.md`.

Do not turn the flag on for normal reading. Experimental extraction uses a
different `TEXT_LAYER_VERSION`, so a cache built with the flag cannot be
reused as the default layer. See `bench/reader/README.md` for the order
diagnostics. The lane-inversion count does not judge a jump from one column
to the next.
