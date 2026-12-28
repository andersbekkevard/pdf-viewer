# Verification

Use the existing automated checks and a narrow real-surface verification loop before
calling work done. Tests live in `daemon/tests/` and `scripts/tests/`; they use temporary data.

```bash
uv run --directory daemon python -m unittest discover -s tests
uv run --no-project python -B scripts/tests/test_setup.py
node scripts/tests/test_reader_rasters.cjs
node scripts/tests/test_reader_state.cjs
node scripts/tests/test_reader_text.cjs
node scripts/tests/test_livereload.cjs
```

## Verification surfaces

Browser checks run headless against a scratch daemon and cache; they never drive the owner's
Chrome, use his profile in place or open a window that takes focus. The real Chrome with the
real Vimium settings, and Raycast, require those actual surfaces; a standalone browser check
cannot establish their integration. Daemon/cache behavior can also use curl and logs.
Use existing browser tools for ad hoc verification; add a durable test dependency only when
the task calls for it.

## End-to-end reader timings

On macOS, check the service that actually renders the page with
`launchctl print gui/$UID/com.anders.pdf_viewer`. A service still showing
`spawn type = background` needs a fresh bootstrap through `scripts/setup.sh`.
Restarting the process with `kickstart` retains its previous configuration.
Compare the same document, page, display scale and cache state in isolated
profiles. When investigating delays in production, repeat the test with a
disposable LaunchAgent that uses the installed process type. A daemon started
directly in the terminal can have very different scheduling. For cloud files
also check whether the file provider first had to download the source.

Use the [paired Mac benchmark](../bench/perf/ux/README.md) for document opens,
searchable text, Vimium scrolling, jumps, search, zoom and switching.
Run the immediate-input variant separately. The driver uses the normal
extensions and keyboard paths. It rejects mismatched pages and scales and
records the request history of each web open.

For complete reading tasks run the same driver with `--tasks`, then
`check_records.py` and `score_tasks.py --enforce`. Keep both percentile
scores, the time summed across tasks and all per-task regressions. The
separate control scripts check the final reading position, search races,
instant selection, the keyboard layout on each zoom press, frame pixels,
the opening surface, counter fade, pinch after reopening at high zoom,
coalesced trackpad input and fixed control positions while zooming.
`check-reverse.cjs` also switches between the two inputs while the reader
is waiting for a previous zoom's image tiles.
Inspect `p95FrameMs` and `maxFrameMs` for each pinch. The frames include the
wait for sharp pixels. `sharpAfterMs` measures the interval from the last
scale change to the first frame with the verified replacement. A stationary
button can coincide with a stalled frame. The one-second limit catches
severe stalls only. Retain shorter
pauses in the results, including those during browser content scans.
Use the [benchmark commands](../bench/perf/ux/README.md#reproduce) against
two disposable profiles and caches.

## Session checklist

Before implementation:

```bash
curl -fsS http://localhost:7435/healthz
```

If the daemon is down and the work needs it:

```bash
uv run --directory daemon main.py
```

For the launchd-managed daemon:

```bash
launchctl kickstart -k gui/$UID/com.anders.pdf_viewer
tail -f ~/.cache/pdf_viewer/daemon.log   # daemon; the Raycast open script logs to ~/.cache/pdf_viewer/log
```

Before calling work done, run `git diff --check` and report what was checked and the
result.

If verification is blocked, leave the item in `TODO.md` and say what the
blocker is, what was attempted, and the exact missing artifact or user action.

## Overlay smoke test (standard check for overlay changes)

`scripts/smoke-viewer.sh` is the fast, self-contained check
for overlay changes. It generates one synthetic page with reportlab
through `uv`, boots a scratch reader daemon on a free loopback port with its own
temporary cache and state database, and uses cached Playwright/Chromium headlessly.
It checks overlay/sidebar boot, native `window.find`, zero console/page errors
and zero failed overlay asset requests, then stops the daemon and removes the data.
It never touches the owner's daemon or cache. `PDFV_PORT=7441` requests a particular
free port; an occupied requested port fails rather than using that daemon.

## Overlay regression checks

```bash
scripts/verify-overlay.sh                      # self-contained, headless
scripts/verify-overlay.sh http://127.0.0.1:7441/r/<hash>/
scripts/verify-overlay.sh --only geometry,navigation,sidebar,commands,search
```

With no target, the harness generates a 160-page version of the outline/link fixture
from `verify-vimium`, long enough for the jump checks. All scratch data and processes
are cleaned on exit; no Playwright installation or owner browser profile is used.
Full URLs select their own origin for resets and state requests.
Cached-document runs reset the target's preferences and per-document state, so use
a disposable document/cache. They require enough pages, text, outline and internal
links for the requested groups; absent outline/link cases are explicitly reported.

The groups are geometry, navigation, sidebar, commands, search, quickopen, smoke,
interaction, paint, quality, pins and selection. Quality compares screenshot
pixels against the decoded PDFium images at fit and fractional zoom, after
switching to tiles, and after changing display density. It also checks
panning, tile release, a delayed replacement during zoom and inherited
highlight colours on lines and nested spans. Run the [fractional display
check](../bench/perf/ux/README.md) on a Mac as well. Half-pixel offsets
can produce exact pixels on Linux while shifting rows of glyphs on
macOS. The resize test holds a
`⌘0` redraw across a change of display width and density, then checks
both the page width and saved setting. Quickopen also generates an outline-less
second document (`PDFV_OTHER_URL`) for `⌘P` and the page-list fallback; it checks
that a preview and `Esc` (or a blur, or a click outside) restore the exact
position, that `Enter` adds one history entry, prefixes, fuzzy ranking, Find,
marks, the sidebar case and `:print`. Interaction holds back text requests to
check that an early search waits for the match and Escape cancels a pending
jump. It also covers arrows, Space/Shift-Space,
PageUp/PageDown/Home/End, Cmd-Z/Cmd-Shift-Z, Cmd/Ctrl plus/minus/0 (page width changes
while sidebar width stays fixed), dark pages, the brief counter, quote copying,
accessible expiring toasts, and position/zoom/marks restored from daemon state after
clearing localStorage. Further checks assert transparent text and, on a fresh
generated document, hold text-range responses until the first raster paints, then
require all text and `data-reader-text="complete"`.

These checks exercise trusted Playwright keys without Vimium loaded. They complement
the real-extension check below and cannot prove the owner's real Chrome, Raycast or the native Cmd-F bar.

## Vimium check

`scripts/verify-vimium.sh` runs the viewer under the
real Vimium extension. It copies `PDFV_VIMIUM_DIR`, defaulting to `~/repos/vimium` and then
the Chrome Default profile's Web Store installation. Headless Chromium runs both
extensions in a scratch profile with a temporary daemon, cache and state database.
With Anders Vimium, a generated document opens through the daemon, at
its file address and on a local web server. There are no PDF rules. A
conflicting site rule passes `g` to an ordinary page with `#page=1`, while
`gg` still jumps to the top of the reader. The checks also cover shared
marks in both directions and the fork's focus probe. Stock Vimium uses the
two [manual rules](keybindings.md#vimium-setup).

Keys are trusted CDP key events, so they pass through Vimium's handlers as typed keys do.
The checks cover `j k d u` steps at fit zoom and at zoom 2, `gg` / `G`, link hints for PDF
links, outline entries and overlay buttons (including both jumps), visual and caret mode
with `y` (the headless clipboard is separate from the macOS pasteboard), the overlay keys
and Esc chain, sidebar scroll scoping and page console errors. A string check, with no
browser, shows that a rule containing `<c-f>` would pass plain `f` to the page, which is
why the documented rule leaves `<c-f>` out. The default run is headless.

Exit status 0 means no regression: every check passed. A FAIL line is a regression. The
script does not prove the owner's real Chrome and Vimium settings, held-key scrolling speed,
the browser's own Cmd-F find bar or a sign-in host. It has no baseline file.

## Pick the right proof

Use the smallest proof that exercises the changed behavior:

- **Overlay UI / keyboard work**: open a document on a scratch daemon in a
  headless browser, perform the key sequence or pointer action, and confirm the
  visible state with Browser/Playwright screenshot or DOM snapshot.
- **Overlay behavior (any `assets/overlay*` change)**: run
  `scripts/verify-overlay.sh`, or point it at a disposable document with an
  outline and internal links on a scratch daemon. Groups (`--only geometry,navigation,sidebar,commands,search`)
  cover Vimium-sized steps and zoom (ADR 0012), page and chapter jump landing,
  marks and resume, sidebar keyboard commits, palette commands, preferences,
  settings, the cheatsheet and `/` search. Held-key Vimium scrolling speed still needs the real browser.
- **Native browser find**: use a large PDF, open native Cmd-F, search
  for text outside the initially visible pages, press Enter through matches, and
  confirm the active highlight is visible on the expected page. Check normal
  reload and hard reload if stale assets are suspected.
- **Selection behavior**: use a real PDF page, perform the exact drag
  or visual-mode action in question, and verify both visible selection and
  copied clipboard/plain-text output when relevant.
- **Daemon/cache behavior**: verify with `curl`, `rg ~/.cache/pdf_viewer`, and
  the daemon logs. A browser check is still needed if the route changes user
  navigation.
- **Extension redirect behavior**: run `scripts/verify-extension.sh`, which
  loads a patched copy of the extension in Chromium against a scratch daemon,
  cache and web origin (open PDF; sign-in-gated PDF on a new and on a known
  host, with the time from navigation start to the first raster; gated
  reopen; a slow transfer through the holding page; HTML instead of a PDF; an
  HTML page on the gated host; expired session; query-preserving quote links;
  local high-zoom tiles, Command-S and exact download bytes; disabled entries;
  documents opened again: expired and removed links, `?id=` addresses, two
  tabs, a moved local file, the toolbar button, a daemon restart and an
  extension reload; daemon down and back). `--again` runs only that group. The default command runs both the compatibility
  rules and the installed handler. On supporting Chrome versions it checks
  single-use links, changed responses and exact original bytes. It also
  tests cache-only hits and responses requiring validation, checking that
  a 304 and a later replacement each contact the host once.
  `scripts/verify-extension.sh --opener` checks only that a page which opened
  its own PDF can neither list the library nor reach another document there.
  `scripts/verify-extension.sh --landing` runs just the held-open arXiv
  fixtures on a scratch origin. It checks the version, date, range bounds,
  reuse of a received image, a distant block, anonymous requests, visible
  text and sharp pixels before transfer ends, selection and links after
  completion, and exact bytes on disk. It also checks a wrong byte under
  valid headers, a mixed-size document and an intentionally delayed figure.
  A first-page fixture withholds everything after the first 32 KiB until
  a sharp, selectable page is visible. It checks that the two ranges skip
  the unused gap between the page dictionary and the cross-reference table.
  During that delay the test verifies text pixels, selection and scrolling,
  then checks the figure, text and scroll position after delivery.
  Smaller test files exercise the 180 ms decision on both sides of the
  first MiB. A direct jump must use the original response to reach an
  image placed after 4 MiB of padding, without refetching that prefix.
  A separate first-page check holds the original open during a large
  cover image render. It permits only the final MiB in range requests
  and verifies the 4 MiB prefix was read from the original.
  Five more covers initially hold back all but the first 1.5 MiB. They
  check a split read, refusal of its last section, changed bytes under
  valid headers, cancellation when the original catches up, and a second
  missing object. A changed byte requires a reload. The other four must
  preserve selection. All five must store the complete original.
  Another file has bookmarks in the middle of 9 MiB of padding.
  Only the tail may be requested before the cover appears. Quick open
  stays focused with a typed query while the original finishes, then
  Enter must follow the newly available section and update the sidebar.
  The daemon tests separately withhold a page resource to verify that
  deferring bookmarks cannot turn a missing page object into a success.
  Two checks finish a download during rendering. With storage blocked,
  the pending render must appear in under a second. With the render
  blocked, the complete original must open independently.
  A delayed supplementary request must be cancelled when the original
  reaches the same bytes. A large cover has to show its full illustration
  before the end of the transfer without disturbing a selection or scroll.
  Refusing the figure must still open the full file. Changing a byte in a
  section after the illustration appears must cause a clean reload. The
  daemon tests also check exact image equality, missing reads, duplicate
  chunks and the image size boundary with a short PDF prefix.
  Use `node scripts/tests/test_arxiv.cjs` for the range and revision checks.
  For live measurements use the [first visit benchmark](../bench/perf/ux/README.md#first-visits-to-arxiv).
  For repeatable comparisons use [local replay](../bench/perf/ux/README.md#replaying-the-same-papers-offline)
  with one shared bandwidth limit for the download and every range.
  Set
  `PDFV_VERIFY_BIG_MB=24` to include a 24 MB authenticated transfer.
  Local checks leave immediately after a page jump and verify the daemon's
  saved position independently of the browser. A link to a different
  page must override that position and survive reload. The local viewer
  must leave ordinary HTML intact. `PDFV_VERIFY_PORT=<port>` moves the scratch daemon
  (the origin goes to that port + 1000) when another checkout runs it too;
  `PDFV_VERIFY_RTT_MS` and `PDFV_VERIFY_MBPS` shape the origin's network
  (default 60 ms, 100 Mbit/s). Then verify in Chrome with the unpacked
  extension reloaded: the script cannot prove the real profile, Vimium, a real
  sign-in host or its cookie policy.
- **Reader (`daemon/reader.py`, `daemon/pdfium_doc.py`, reader overlay
  modules)**: `uv run --directory daemon python -m unittest discover -s tests`,
  then `uv run bench/reader/run.py --tier t1 --out <json>` and
  `python3 bench/reader/compare.py <json>` against a scratch daemon on a spare
  port. A change may not lower find
  recall, copy similarity or highlight IoU, or add a failure class.
- **Page image quality**: `node scripts/tests/test_reader_rasters.cjs` checks
  scheduling and rejection of an undersized response. Run
  `scripts/verify-overlay.sh --only quality,paint` to check Retina first paint,
  zoom, high-zoom tiles, panning, pixel-ratio changes and page jumps in Chromium.
  It compares screenshot pixels at fractional zoom with the lossless PDFium
  image. The daemon tests compare tile pixels with the equivalent full image.
- **Memory/performance work**: define the measurement first, run it before and
  after on the same document, and report the numbers.
- **Docs-only work**: verify links, command accuracy, and `git diff --check`.

### Scorecard isolation

Give `bench/reader/run.py` the scratch daemon's `PDF_VIEWER_CACHE_DIR` and
a private `PDFV_BENCH_SCRATCH` directory. The `--base` flag only selects the
server. Without these environment variables, the scorecard checks the
owner's cache and shares `/tmp/pdfv-bench` with other runs.

Known scorecard finding (2026-11-10): on documents `8567362c2276` and
`8abe6308619d`, the unmodified driver can report loaded/decoded rasters with
zero image bounds and blank screenshots (`raster-no-box`, `blank-page`,
`visual-diff-high`). A diagnostic delay after hiding benchmark chrome cleared the first document,
while disabling content visibility in screenshot CSS cleared the second; neither
intervention cleared both. Layout/paint readiness remains an unresolved known
finding. Keep the original failures visible rather than relaxing the scorecard. Text/copy/find remain intact.

## Artifacts

- Keep temporary Browser/Playwright output out of commits unless it is useful
  evidence for a review.
- If a screenshot or trace should be kept, store it under `output/playwright/`.
- Do not create new top-level artifact folders.

## Close-out standard

Work is done only when all three are true:

1. The behavior is implemented or the research question is answered.
2. The owning docs are updated or explicitly not affected.
3. The command or browser flow and its result are reported, and the item is gone from `TODO.md`.

## Raster lifecycle regression

Run `node scripts/tests/test_reader_rasters.cjs` for the reader's raster
scheduling contract (request order and cap, release, zoom settling). It does
not establish renderer memory, scroll latency or Vimium integration; those are
`bench/perf/`.
