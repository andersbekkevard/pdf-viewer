# Cache design

`~/.cache/pdf_viewer/` holds the library (which documents exist, under which
names, from which sources), the stored copies of downloaded PDFs, the reading
state, and everything the reader derives from a PDF. This doc captures the
decisions behind it that aren't obvious from reading the code.

`PDF_VIEWER_CACHE_DIR` points a scratch daemon at another directory; the
checks use it so they never touch the real cache.

## Catalog interface

`daemon/catalog.py::CacheCatalog` is the single owner of the cache's
filesystem semantics. Its interface resolves a local path or remote URL,
exposes extension and library entries, reconstructs native sources, and
performs rename, disable, and delete mutations. `daemon/main.py` is the HTTP
adapter at this seam: it validates route-specific input, translates catalog
errors into HTTP responses, records visits, and emits extension signals.

Callers must not reproduce `mappings.tsv`, `entry.json`, `disabled.json` or
safe-mutation rules. Configure a `CacheCatalog` with a cache root instead;
temporary-directory tests in `daemon/tests/test_catalog*.py` exercise the
interface without launching FastAPI or a browser.

## Layout

```
~/.cache/pdf_viewer/
├── log                  events from scripts/open-in-reader.sh
├── daemon.log           the daemon's own log
├── mappings.tsv         entries written by the retired conversion scripts (see below)
├── disabled.json        per-hash custom-viewer disable list
├── _gated_hosts.json    hosts whose PDFs need the browser's session (docs/reader.md)
├── visits.db            SQLite event log (hash, ts, kind) — see below
├── opens.db             one row per open attempt (docs/observability.md)
├── state.db             per-document viewer state (position, marks, zoom, pins) — see below
├── <hash>/              one dir per unique document
│   ├── _source/         the PDF: a download (remote) or a snapshot (local file)
│   ├── entry.json       name and source of the entry
│   ├── meta.json        title, author, page count, file size, printed title (from PDFium)
│   └── reader/          derived reader artifacts, safe to delete (docs/reader.md)
│       ├── shell.html   page frames, text lines, links, outline (once all text exists)
│       ├── structure.json  page sizes and outline, so a reopening needs no PDFium worker
│       ├── text/<k>.json   text and link markup of pages 32k+1…32k+32
│       ├── icon-v<N>.png   tab icon cut from the first figure (or icon-v<N>.none)
│       └── px/<width>/<page>.{jpg,png}   rasters by device width, size-limited
└── ...
```

The daemon serves `/_assets/*` straight from the repo's `assets/` directory
and, from an entry directory, only `meta.json` and the reader's own routes
under `/r/<hash>/`. Nothing else in the cache is reachable over HTTP.

## Entries

An entry's identity is `<hash>/entry.json`, `{"name": ..., "source_ref": ...}`
(plus `renamed` after `:rename`, and `source_refs`, `local_stamps` for local files), written by
`CacheCatalog.register` when a PDF is first opened. The daemon is the only
writer. It keeps them in memory and, when an entry comes or goes, reads again
only the files whose inode, time or size changed.

### Entries from the retired conversion engine

Until 2026-11-11 documents were converted to HTML by pdf2htmlEX
([ADR 0015](adr/0015-retire-pdf2htmlex.md)). The conversion scripts recorded
each entry as a `mappings.tsv` row: `timestamp<TAB>source<TAB>hash<TAB>html-path`.
Those rows are still read, so the documents stay in the library:

- `mappings()` returns the TSV rows plus every manifest, and a TSV row wins
  for a hash that has both. A row's name is the stem of its `html-path`,
  which is where `:rename` kept the names of converted entries; `:rename`
  on such an entry rewrites that path in the row. The HTML file is never
  read and need not exist.
- The entry opens in the reader from `_source/*.pdf` or, for a local file,
  from the file at the recorded path. With neither on disk, an entry whose
  source is an `http(s)` URL stays listed and downloads the PDF again when
  opened (`/read?url=…`); one whose local file is gone is left out.
- `/<hash>/<name>.html`, the address old tabs, bookmarks and history hold,
  redirects to `/r/<hash>/`.

The converted files in those directories (`*.html`, `*.light.html`,
`page-images/`, `page-fonts/`, `thumbs/`, fonts and scripts) are unused and
can be deleted; nothing reads them. Keep `_source/`, `entry.json` and
`meta.json`.

## Hash keys

Two different algorithms, picked deliberately:

- **Local PDF**: `sha256(file bytes)[:16]`, the content hash
  (`_content_hash` in `daemon/catalog.py`). Moving or renaming a file keeps its cache entry,
  and the same book under two filenames is one entry. The daemon first
  looks the path up among its registered entries and only hashes on a miss.
- **Remote PDF**: `sha256(host + path)[:16]`, with the query string
  stripped. This is what makes signed URLs (Blackboard, S3,
  CloudFront, Azure, GCS) hit cache across sessions: the path carries
  the stable document ID, the query string only ephemeral auth state.
  The exception is a path that does not end in `.pdf` and a query that
  says which document is meant: `openreview.net/pdf?id=…`,
  `getPDF.jsp?arnumber=…`, a mail attachment's `?attid=…`. Those items
  (`_DOCUMENT_ITEM` in `daemon/catalog.py`), sorted, are part of the key.
  Without them every paper on such a site would share one entry.

## URL normalization

Stripped as ephemeral:
- All `X-Amz-*` params
- `X-Blackboard-*` params
- `X-Goog-*` params
- `Expires`, `Signature`, `response-cache-control`,
  `response-content-disposition`, `response-content-type`

Kept as cache-key basis: **host + path**, plus the identifying query items
described above.

## Display filename (remote PDFs)

Resolution order:
1. Parse `response-content-disposition` query param (often contains the
   real filename, e.g. `filename*=UTF-8''sqlite(1).pdf`).
2. Fall back to the last path segment, append `.pdf` if missing.
3. Last resort: the hash itself.

## meta.json

`<hash>/meta.json` holds `title`, `author`, `pages`, `file_size` and the
other document-information fields PDFium reports, and `heading`: the title
printed on the first page (its largest text, clearly larger than the body;
null when there is none). The reader writes it the first time an entry opens
(`Reader.meta`), and adds `heading` to a meta.json written before it existed.
The library, quick open and the sidebar header (author and page count) read it; the PDF is never
opened to list the library. Entries converted earlier may carry extra keys
(`provenance`, pdfinfo fields), which are ignored.

A document's title (tab title, finder rows, the reader address) is, in
order: a name chosen with `:rename`, a usable metadata `title`, the
`heading`, the entry name (`CacheCatalog.display_title`). A name counts as
chosen when it is neither the source URL's file stem nor that of the stored
PDF: arXiv serves `/pdf/2610.20563` as `2610.20563v1.pdf`. A local file that was
moved, renamed or copied goes by the path it was last opened at, unless its name
was chosen: `:rename` records that as `renamed` in `entry.json`. Without that
record, a name that is the stem of any of its paths was never chosen.

## Opening a document that is not stored yet

- **Remote URL** (`/view?url=`, `/view-raw?<url>`): the daemon downloads the
  source into `_source/` and redirects to `/r/<hash>/`. For a host behind a
  sign-in it holds the navigation while the extension supplies the bytes
  from the browser's session ([reader.md](reader.md), "Sign-in-gated
  sources"). `_gated_hosts.json` (`{"hosts": [...]}`, at most 500) lists the
  hosts for which that was needed, so their later opens skip the cookie-less
  download. Deleting the file only costs one cookie-less attempt per host.
  The `*-raw` routes read the entire raw query string as the remote URL so
  signed URLs with `&` parameters are not split into daemon query params.
- **Local file** (`/view?path=`, `/view-file-raw?<file-url>`): see "Local
  file revisions" below.

When neither the daemon nor the extension can get the bytes, the tab is sent
back to the original URL with the `_pdfvw=passthrough` marker and the
browser's own viewer opens it.

## Native fallback / disabled entries

`disabled.json` stores a sorted list of cache-entry hashes whose source PDFs
should bypass the custom viewer. The `:disable` / `:native` palette
command marks the current hash disabled and opens `GET /native?hash=<hash>`,
which serves the source PDF as `application/pdf` when available. For local PDFs
that streams the original file (Chromium blocks http→file redirects), or the
stored snapshot once that file has been moved or deleted. For
remote PDFs it prefers the stored `_source/*.pdf`; if none exists, it
redirects to the original URL with the `_pdfvw=passthrough` marker.

The extension reads the same state from `/cache-urls`. Active entries install
redirect rules; disabled entries install higher-priority allow rules so future
clicks stay in Chrome's native PDF viewer. In that viewer the toolbar button
always turns the reader on, also for a PDF that ended there for another reason
or was never opened in the reader. The daemon also honors
disabled state inside `/view*`, so stale extension rules cannot force a
disabled PDF back into the custom viewer.

## Visit tracking

`daemon/visits.py` maintains `visits.db` (SQLite, WAL mode,
`synchronous=NORMAL`). Every reader shell load inserts one row
`(hash, ts, kind)` via a FastAPI `BackgroundTask` — off the response
path, so a broken DB can never break serving. Aggregates computed at
query time; personal-use volume keeps the events table tiny for years.

Powers `/stats`, `/stats/recent`, and the frecency order of the library
(home page, quick open's `⌘P` / `⌘K`, `:open`). A session is one 15-minute
bucket with a visit; frecency is the sum over sessions of
`0.5 ** (age / 7 days)`, so a document read every few days stays above one
opened once today, and old habits fade behind recent use.

`GET /library?view=finder&current=<hash>` is the overlay's compact form: per
document the display title, author, source host, file name, pages, saved page
(from `state.db`), last read (the later of the last open and the last saved
position change) and score, with `previous: true` on the most recently read
document other than `current`. The last read time retains millisecond precision
for position changes, so two rapid switches can resolve to different documents.
It reads `mappings.tsv` once per listing. 500
entries list in well under a second.

## Per-document state

`daemon/state.py` keeps `state.db` (SQLite, WAL; `PDFV_STATE_DB` overrides
the path). Each `(hash, key)` row holds a JSON value (under 64 KB) and an
updated-at `ts` in ms. The keys are `position`, `marks`, `zoom`, `pins` and
`outline`.
`daemon/state_routes.py` serves it as `GET /entry/<hash>/state` and
`PUT /entry/<hash>/state/<key>` with body `{"value": ..., "ts": ms}`;
invalid input is a 400. `DELETE /entry/<hash>/state` clears a hash's rows
(test-harness reset), and deleting an entry forgets them too.

Merge rule: last writer wins by `ts`, and an older `ts` never overwrites a
newer one (a tie keeps the stored row). `marks` merges per letter by each
mark's own `ts`; clearing a mark stores a tombstone `{"deleted": true, "ts"}`
so a stale browser cannot resurrect it. `pins` merge one by one
([pins.md](pins.md#two-tabs-at-once)).

The daemon keeps one idle connection open. Without it each save closed the
last connection, and SQLite then wrote its log back and waited for the disk.

The `page` in a position is the one most visible to the reader. Its optional
`anchor` stores the page at the top of the scroller and fractional `x` and
`y` offsets within that page. That can be the preceding page. A small
negative `y` represents the gap above the page. An old position without a
valid anchor still opens at its saved page. When a registered file changes
content, the new revision receives the position as it is, so a tab stays where
it was through a rebuild. A page the new revision no longer has becomes its
last page, without the offsets.

After 120 ms without a scroll, navigation saves the current position.
Hiding a tab or closing it flushes the last move even before a scroll event
or timer runs. A temporary preview preserves the position where it began.
Explicit `#page=` and `#pf` links take priority. A late position cannot
override movement within the same page.

The overlay (`assets/overlay-state.js`) reads synchronously from a copy
seeded from localStorage, so first paint and resume never wait on the
network, then merges the daemon copy and pushes whatever the browser held
that was newer. That push is the migration of pre-existing localStorage
state, from either origin. A differing saved zoom is applied, and a place that
came with it is then found again, since the old size may not have reached it. Without
the routes (an older daemon, detected
through `/openapi.json` so no 404 reaches the console) or without a daemon,
the overlay uses localStorage alone.

An in-place reader uses extension storage for its local copy. The loopback
reader uses localStorage. The daemon copy is shared across browsers and
profiles on the same machine. Global preferences stay in the browser.

## Find text

Native browser `Cmd-F` indexes the full document because `.pf` carries
`content-visibility: auto` (see ADR 0009): off-viewport pages skip paint
and layout but their text stays in the DOM. No per-document index file is
generated or fetched.

## Size

**LRU eviction of entries is deliberately not implemented.** Page rasters
under `reader/px/` are size-limited by the reader; stored PDFs are not.
Add a pruning script when cache size actually becomes a problem.

## Deletion

- **Single entry**: `:delete confirm` in the viewer (`DELETE /mapping/<hash>`),
  which removes the directory, the `mappings.tsv` row, the visits and the
  reading state.
- **Everything**: `trash ~/.cache/pdf_viewer/`. Derived data is rebuilt on
  the next open. What is lost: stored copies of downloaded PDFs (sign-in
  ones need the session again), names given with `:rename`, the library
  list, visit history and reading state.

## Memoization

The daemon memoizes content-hash lookups by `(path, mtime_ns, size)`,
so repeat requests on a 40 MB textbook re-hash exactly once per daemon
process lifetime.

## Local file revisions

Reader opens validate an immutable `_source/source.pdf` snapshot before publishing
its content hash. The local path (absolute, symlink components preserved) is
tracked in `entry.json` with `source_refs`, `local_stamps` and page count. Reopening
a changed registered path copies position, marks and zoom to newly seen content;
page numbers stay the same and clamp to the new final page. A name chosen with
`:rename` carries over, and so do the visits of an entry this replaces, so a
document rebuilt often keeps its place in the library. Existing target-content
state wins, preventing an unrelated source from overwriting it. Opening an unrelated
path never copies state from another path. Identical bytes still share hash state.
Both `/read?path=` and `/view-file-raw?<file-url>` use this registration path.

A superseded entry is deleted, including its rasters, text, OCR and source snapshot,
only when no other registered source refers to it. Old state rows remain available
to late writers, but are never used for an unrelated path. A moved/renamed file with
unchanged bytes shares its hash. Deleted originals leave the last valid snapshot
readable. Invalid, truncated or changing saves return 409 without replacing it.
Snapshot creation uses copy-on-write when supported. The reader compares size,
inode, mtime and ctime across snapshot creation and PDFium validation. A freshly
saved PDF opens as soon as the snapshot passes the EOF and PDFium checks.
EOF is required within the final 2 KB; unusually padded PDFs may need resaving.

## Remote revisions

Opening a remote URL checks the server for the current revision. With
Chrome's PDF handler, the current navigation supplies the file. If Chrome
answers from its cache without contacting the server, the extension
reloads once to ask Chrome to validate its copy in the same session.
A validated response also has the cache flag, but its navigation timing
includes the response headers. It needs no further request.

The [arXiv opening path](in-place.md#reading-a-large-arxiv-paper-during-transfer)
can show a requested page while the original response is in flight. Its
temporary sections never update the library, validators or disk caches.
The complete navigation response remains the sole source for publication,
revision checks and downloads.

For direct and compatibility fetches, ETag and Last-Modified
response headers are stored in `_source/validators-direct.json` or
`validators-browser.json`. The next request sends If-None-Match and/or
If-Modified-Since. A 304 Not Modified response reuses the source without
reading or comparing a PDF body, retaining its modification time and renders.
Validators are scoped to the exact URL (including query), the direct/browser
fetch context and the stored source's modification time and size. Missing,
corrupt or mismatched records and sources cause an unconditional download.
A server without validators also needs a full download. A 200 replaces the
validator record, including clearing validators omitted in that response.

Failed fetches leave the stored PDF intact. When the very address it came from
answers with an error (an expired signed link, a document taken down), the
stored copy opens.
A 401 or a page in place of the PDF follows the normal native/sign-in fallback,
except for a document opened from the library
([in-place.md](in-place.md#between-the-two-addresses)).

A streamed response is published only after PDFium has read its page sizes. A
PDF that asks for a password or is too damaged goes to Chrome's own viewer, and
neither enters the library nor replaces a stored copy. As in Chrome, `%PDF` may
start anywhere in the first 1024 bytes. Identical downloaded bytes keep their
modification time and derived caches. Changed bytes replace the source atomically,
retaining the entry identity, stored filename and reading state. Shells, text,
metadata, OCR and rasters use the new source revision; raster URLs include the
revision so an old browser image cache cannot mask a change. Already-open tabs
do not poll remote servers. Reopen the PDF URL to check for updates.
Even a conditional request adds a server round trip.

After editing `extension/background.js`, reload the unpacked PDF Viewer extension
in Chrome to activate conditional requests for browser-session fetches. An older
running worker still downloads the full body, preserving freshness.
