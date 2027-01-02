# Verification

```bash
scripts/check.sh --lint   # seconds
scripts/check.sh          # lint, unit tests, overlay smoke test
scripts/check.sh --all    # also every browser suite below
```

Git runs `.githooks/pre-push` before each push. It checks out the pushed commit in `~/.cache/pdf-viewer`,
runs `scripts/check.sh` there, and refuses the push when that fails. A push that changes only documents
gets only the check of the documents. The browser suites are not part of it: run the one you need below.

Everything runs headless with a daemon, cache and browser profile of its own, in the browser
version `package.json` pins (installed at first use). Nothing touches the owner's daemon, cache or
Chrome.

## Look at it first

`scripts/drive <pdf>` opens one PDF, does the steps you give it, prints the state after each and
saves pictures. Add `--in-place` for the PDF at its own address. Exit status 1 means the page
logged an error.

## The suite of the surface you changed

[map.md](map.md) names the check of each feature.

| Changed | Run |
|---|---|
| `assets/overlay*` | `scripts/verify-overlay.sh`, or `--only <group,…>` while working |
| Keys, focus, scrolling, links | also `scripts/verify-vimium.sh`: the reader under the real Vimium |
| `extension/`, or overlay code that runs in place | `scripts/verify-extension.sh`; parts: `--local`, `--again`, `--landing`, `--opener`, `--startup` |
| Local files, live reload | `scripts/verify-local-reload.sh` |
| Text, rasters, `daemon/pdfium_doc.py` | unit tests, then the [scorecard](../bench/reader/README.md) with `--tier t1`: find, copy and highlight scores may not fall, and no failure class may appear |
| What is stored for a raster, icon or recognized text | `daemon/tests/test_versions.py` asks whether the version must rise |
| Speed or memory | measure before and after on the same document: [bench/perf](../bench/perf/ux/README.md) |

`scripts/verify-overlay.sh <url>` runs on a document you already have; it resets that document's
state, so use a disposable one. The extension suite takes `PDFV_VERIFY_PORT` when another run uses
its port, `PDFV_VERIFY_RTT_MS` and `PDFV_VERIFY_MBPS` for the network it imitates, and
`PDFV_VERIFY_BIG_MB=24` for a large signed-in transfer.

## What none of them proves

The owner's real Chrome with their Vimium settings, a real sign-in host, Raycast, the browser's own
`⌘F` bar, how fast held keys scroll, and half-pixel text rows on macOS. Check those there, after
reloading the extension in `chrome://extensions`. For timings on the Mac, first look at
`launchctl print gui/$UID/com.anders.pdf_viewer`: a service that still shows
`spawn type = background` runs slowly until `scripts/setup.sh` installs it again.

## A complaint

`ctx verdict list --open` holds the owner's words about this project. Reproduce it with
`scripts/drive`, turn it into a check that fails, fix it, and show the same check or picture after.
Close it once the fix runs on the Mac: `ctx verdict mark <id> --status fixed --commit <sha> --note
<the check>`. A mistake made twice was copied from somewhere: remove that example first, then make
it impossible with an API or a lint rule, and write a sentence only if neither works.

## Done

The behaviour works, the page that describes it is right, the command and its result are reported,
and the item is gone from [TODO.md](../TODO.md). If a check cannot run, say what blocks it there.
