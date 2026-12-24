# Reader performance

Run both builds on the same Mac. Use the same driver outside both source
trees and give it a fresh destination. The measured application includes the
daemon, the unpacked viewer extension, and the corresponding Vimium fork.
Neither build uses an owner profile, library or cache.

## First visits to arXiv

The live check uses a fresh browser profile and scratch daemon. Choose the
paper IDs before the run. Supply a JSON array like
`[{"paper":"1406.2661","page":4},{"paper":"1706.03762","page":1,"plain":true}]`.
The `plain` option opens a first page without a fragment. Each paper must
appear once, including across versions. There is no URL preflight.

With the same Playwright setup as [Reproduce](#reproduce), run

```bash
node bench/perf/ux/arxiv.cjs "$PWD" ~/repos/vimium papers.json result.jsonl --live
```

This explicitly contacts arXiv for up to 24 papers. The driver leaves
16 seconds per request between navigations, including supplementary ranges,
and stops on HTTP 403 or 429. Use a new output path each time.

`paint` measures milliseconds from just before navigation to the rendering
opportunity after the requested page is in view, sharp at the screen's
pixel density and ready for selection, with controls and no opening cover.
If an illustration arrives later, `reading` separately records the first
sharp text preview. The one-second check always uses `paint`, including
all figures on that page.
The observer records wall time and the browser's monotonic time in the
same callback. When wall time is longer by more than two milliseconds,
it wins so a sleeping laptop cannot appear to finish early. A source
file still missing after a minute fails the check.
`responsive` includes a subsequent trusted Vimium `j` and observed scrolling.
`full` includes the wait for the other pages' text. The driver preserves
failures, verifies the final address, byte count, selection and scroll
position, and exits nonzero on any failure or opening of 1,000 ms or more.
The output includes file hashes and timings. It contains no downloaded PDFs.
Measure live requests separately from controlled replay, and report how
many individual papers met the target alongside the median and 95th percentile.
Use the same linear interpolation as the reading tasks. Keep first visits
separate from retests of earlier misses, even if both use clean profiles.

Score a live run offline against the exact list selected before navigation.
Repeat `--batch PLAN RESULT` to combine disjoint batches of the same build.

```bash
uv run --no-project python bench/perf/ux/score_arxiv.py --batch papers.json result.jsonl
```

The report includes all selected addresses. It lists failures separately,
retains slow visits in the percentiles and exits nonzero if any visit
failed or took at least a second. It rejects incomplete batches, duplicate
papers including alternate revisions, reused caches, replay traffic,
mixed versions, missing extensions and inconsistent timestamps.
The four times measure the sharp page, independent
browser observation, scrolling and all searchable text respectively.
Run `uv run --no-project python -m unittest discover -s bench/perf/ux -p test_score_arxiv.py`
to exercise the scorer without making requests.

### Replaying the same papers offline

For a controlled comparison, use identical local files on both runs. A
fixture directory contains one PDF per identifier (for instance,
`1406.2661.pdf`) and an `index.json` array with the `name` (identifier
without the extension) and `sha256` (hex digest) of each PDF. The driver
checks those digests before launch and again on the stored originals.

```bash
node bench/perf/ux/arxiv.cjs "$PWD" ~/repos/vimium papers.json replay.jsonl --replay fixtures 110 35
```

The optional numbers are the total megabits per second and delay before
each response in milliseconds. They default to 110 and 35. The main
download and all byte ranges share the link. Only the temporary extension
points to the replay server on loopback. The browser starts with an empty
profile, just as for live runs. These checks exercise the same page,
selection, keyboard, time limit and final download requirements. They
exclude internet routing and arXiv's response time.

## Twelve complete reading tasks

Use `pairs.py --tasks` for the time to accomplish something with the reader
and Vimium together. Both versions start from the same generated files.
The clock includes command entry, browser automation overhead and the wait
for a sharp, usable destination. There are no pauses between the keys of
a task. A frame must have the requested position, scale, input count and
decoded images. A message sent from the animation frame resolves the
observation after a rendering opportunity. A clipboard task ends only
after reading the generated quotation and checking its exact first line,
page, source URL and query. Run on a dedicated test desktop since this
exercises the system clipboard.

| Task | Measured interval |
| --- | --- |
| Open and find | Navigate to a new local file, open the finder and land on a line 25–37% into it |
| Copy a quote | Triple-click the matching line and enter `:y q` through clipboard readback |
| Read by line | Press `j j j k` and settle exactly 120 px lower |
| Skim | Press `d d d` and reach three half screens lower with all visible pages sharp |
| Go to a page | Type a page number in the palette, press Enter and reach that page near the middle |
| Turn and return | Press `e`, see the following page, press `q` and see the starting page |
| Zoom and fit | Magnify with Command-Plus, then return to fit with Command-0 |
| Find and return | Reach a match at 86% of the document, dismiss search and undo to the same line |
| Return to a pin | Recall the saved passage with Control-Shift-O from another page |
| Reopen | Navigate to the same local file and return to the same horizontal and vertical position |
| Read and cite online | Navigate to a new web PDF, find a distant passage and copy it with its citation |
| Switch back | Press Command-P and Enter and return to the same line of the previous document |

The driver sets up each starting position outside the task clock. It
lets text finish before measuring scrolling, and separates independent
journeys to avoid previous-document ties in older builds. Reopening and
switching count both corrective `j` presses if the build remembers only
the page. This charges zero human reaction time. Wrong final positions
fail the run. Two switches inside a second, immediate tab close, page one,
late state, search cancellation, text arriving out of order and held keys
have separate checks.

At each percentile, take the geometric mean of the twelve after/before
time ratios and subtract it from one. Each task has equal weight.
`--enforce` requires at least 40% at both the median and the 95th
percentile, and zero corrections on the updated reader. The intervals
resample 2,000 matched sets of whole blocks. The separate `total` rows
in `groups.csv` sum all twelve timed intervals per journey. They answer
how much elapsed time the mix saved. Individual regressions remain visible
in `summary.csv`.

## Ten individual timings

These ten checks follow the keyboard workflow of this reader. Three opens
separate a new file, a saved reading position and a network response. The
fourth check guards whole-document find against optimizations that show the
first page sooner by delaying the rest. Scrolling, a numbered jump and a
faraway match exercise nearby and distant pages. One zoom and a burst
separate response to a tap from the time to settle after repetition.
Switching documents combines lookup, navigation and restoration. These
are engineering controls, not frequencies measured from a person's history.

The four generated documents exercise a 24-page report with graphs, 64 wide
slides, a dense 192-page two-column journal and a 768-page book. Each appears
twice per block, once on a public origin and once on a cookie-gated origin.
The signed-in session is synthetic. No PDF or cookie leaves the machine.

## Where the clock starts and stops

| Action | Start | First qualifying browser frame |
| --- | --- | --- |
| New local document | Navigation to a new file and content hash | Page 1 at the top with text and a sharp image |
| Saved page | A fresh navigation to the same file without a page fragment | The saved destination at the top with text and a sharp image |
| New web document | Navigation to a unique URL | Page 1 with text and a sharp image at that same address |
| Whole-document text | Same start as the new local open | All ranges complete, no pending pages and text on the last page. Verify text on every page separately |
| Scroll | Send Vimium `d` | Exactly half the viewport farther down, within 0.8 CSS pixels |
| Jump | Send Enter for a page number | The requested page at the standard 8-pixel inset |
| Find | Send Enter for a unique query in Command-K | The matching line about 86% through the document is on screen with the search counter |
| Single zoom | Send Command-= | One step larger at the expected scale |
| Repeated zoom | Send the fourth Command-minus in a sequence 60 ms apart | The final requested scale |
| Switch | Send Enter for the previous document in Command-P | Its saved page at the top, sharp and with text |

Every measured keyboard action also waits for the target raster. Scroll,
jump, find and zoom check nearby visible pages as well. A sharp page requires
a complete image at the display's device width, correct position and extent,
and the reader's ready state. The observer records a task after the matching
animation frame. This measures browser readiness. It cannot measure physical
keyboard latency or light reaching the monitor.

Command selection and typing precede Enter. The main driver allows 80 ms to
confirm a jump or search, 100 ms to confirm a switch and 210 ms before the
first zoom. A separate stress run removes those pauses. It also records
whole-document text completion on reopen, web open and switch. Keep that run
separate from the main measurements. `additional-text.csv` contains those
three controls. They do not contribute to the twenty targets.

## Reproduce

Use uv, Node, Playwright and a matching extension-capable Chrome for Testing.
The Mac runs used Playwright 1.65.0 and Chrome 158.0.8127.18. Set
`NODE_PATH` to the directory containing the installed Playwright package.
The browser comes from Playwright unless `PDFV_CHROMIUM` points to its
executable. Both daemon trees need their own frozen environment.

Set `BEFORE`, `OLD_VIM`, `AFTER` and `NEW_VIM` to the four source directories.
With the current viewer as the working directory, run

```bash
set -eu
ux="$PWD/bench/perf/ux"
out=$(mktemp -d)
uv sync --frozen --directory "$BEFORE/daemon"
uv sync --frozen --directory "$AFTER/daemon"
uv run "$ux/fixtures.py" "$out/docs"
uv run --no-project python "$ux/pairs.py" "$BEFORE" "$OLD_VIM" "$AFTER" "$NEW_VIM" \
  "$out/docs" "$out/main" --first 101 --blocks 32 --trials 8
uv run --no-project python "$ux/stress.py" "$out/instant"
uv run --no-project python "$out/instant/pairs.py" "$BEFORE" "$OLD_VIM" "$AFTER" "$NEW_VIM" \
  "$out/docs" "$out/stress" --first 301 --blocks 4 --trials 8
for run in main stress; do
  uv run --no-project python "$ux/compare.py" --single-response --reader-versions 0.5.1 0.6.0 \
    --before "$out/$run"/before-*.jsonl --after "$out/$run"/after-*.jsonl \
    --out "$out/$run-report"
  uv run --no-project python "$ux/report.py" "$out/$run-report"
done
uv run --frozen --directory "$AFTER/daemon" python "$ux/parity.py" \
  "$out/docs"/*.pdf "$out/docs/checks"/*.pdf
```

The comparison above expects the older separate web retrieval in the before
build and one original response in the after build. `--single-response`
enforces the latter. Add `--before-single-response` to compare two versions
that both read the original response. The raw log records each request.
Pin both reader versions to the builds under test. Omitting the pair requires
identical extension versions. Vimium's version and file access must always match.
The origin delays each request by 60 ms and paces 64 KiB chunks to a nominal
100 megabits per second. A no-store response prevents an accidental warm hit.

Each pair uses the same documents, destinations, device scale of 2, viewport
of 1352 by 878 and browser version. Each arm starts a fresh daemon and
browser, warms them on one separate URL, then runs eight complete journeys.
The file and address are new for every journey. “New” describes an uncached
document in a running reader. Block order and the leading document rotate.
The schedule and driver checksum are saved before starting.

For the complete tasks, use a fresh output path and the same four source
directories, fixture set, browser and daemon environments as above.

```bash
uv run --no-project python "$ux/pairs.py" "$BEFORE" "$OLD_VIM" "$AFTER" "$NEW_VIM" \
  "$out/docs" "$out/reading" --tasks --first 1001 --blocks 32 --trials 8
uv run --no-project python "$ux/check_records.py" "$out/reading"
uv run --no-project python "$ux/score_tasks.py" "$out/reading" "$out/reading-report" --enforce
for check in tasks groups sidebar keys pinch reverse opening zoom; do
  node "$ux/check-$check.cjs" "$AFTER" "$NEW_VIM" "$out/docs" "$out/$check.jsonl"
done
node "$ux/check-zoom.cjs" "$AFTER" "$NEW_VIM" "$out/docs" "$out/matrix.jsonl" --matrix
node "$ux/check-zoom.cjs" "$AFTER" "$NEW_VIM" "$out/docs" "$out/fractional.jsonl" --fractional
node "$ux/check-pinch.cjs" "$AFTER" "$NEW_VIM" "$out/docs" "$out/displays.jsonl" --displays
PDFV_ZOOM_SAMPLE="$out/docs/book.pdf" node "$ux/check-zoom.cjs" \
  "$AFTER" "$NEW_VIM" "$out/docs" "$out/book.jsonl"
```

The controls exercise interrupted search, cross-page copy, a mixed-size
book, page feedback during pinch and pan, keyboard layout changes,
stalled transfers and theme continuity. The pinch test reopens at high
zoom and alternates gestures with keys. It checks every sampled frame
for pointer drift, button movement and browser magnification, including
when Chrome delivers one large wheel event. The reversal test stalls tile
requests, switches between pinch and keys in both directions, then reverses
a pinch before the previous gesture's images arrive. It rejects drift,
blank frames, late scaled images and a wrong final zoom. The display
test moves a live tab between six scale factors. Each must preserve
the same pinch distance in both directions, even for a single large
event, and the same mouse wheel step. Tests compare screenshot pixels
with decoded images at settled zoom. The fractional display test resizes a
centered page, scrolls it, and pans across tile seams at seven display
densities. It rejects gaps in the grid and compares every visible interior
seam against the decoded tiles. A scaled image during a gesture,
a missing image and a changed settled pixel are separate observations.
Synthetic input cannot establish the feel of a physical trackpad.

Keep all samples, including pauses under load. A timeout fails the run.
Compare only complete matched blocks. The 50th and 95th percentiles use
linear interpolation of individual timings (R type 7). For the ten individual
timings each target is half its before value. The report resamples pairs of whole blocks
2,000 times to show sensitivity to run order and load. Check the per-document
and origin breakdowns in `groups.csv` alongside the aggregate. A median or
95th percentile across the four fixtures describes this mix of workloads.
