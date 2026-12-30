# Where a feature lives

Overlay modules are `assets/overlay-<name>.js`. A check named by one word is a group of
`scripts/verify-overlay.sh --only <group>`; the other suites are in [verification.md](verification.md).
To see any of it, `scripts/drive <pdf>` opens a PDF, presses keys and takes a picture;
`--in-place` opens it at its own address, as Chrome does. `verify-overlay` tests on the daemon's
page, the extension suite at the PDF's own address.

| Feature | Keys, commands | Code | Check |
|---|---|---|---|
| Page zoom, fit to width | `⌘+` `⌘−` `⌘0`, `:zoom 2` | `zoom`; page widths in `document` | geometry, quality |
| Sharp page images, tiles at high zoom | | `document`; `daemon/reader.py`, `daemon/pdfium_doc.py` | quality, paint; `scripts/tests/test_reader_rasters.cjs` |
| Turning pages, chapters, jumps and back | `e` `q` `c` `C`, `:42`, `⌘Z` | `navigation` | navigation; `scripts/tests/test_navigation.cjs`, `scripts/tests/test_commands.cjs` |
| Place kept between visits | | `navigation`, `state`; `daemon/state.py` | interaction, navigation; `scripts/tests/test_navigation.cjs`, `scripts/tests/test_state_sync.cjs` |
| Marks and pins | `:mark a`, `Ctrl-Shift-P`, `Ctrl-Shift-O` | `navigation` (marks), `pins` | pins; `scripts/tests/test_state_sync.cjs` |
| Page counter | `⌘⇧.`, `:counter` | `pageno` | interaction |
| Sidebar: outline, pages, pins | `⌘.`, `Ctrl-j` `Ctrl-k` | `sidebar` | sidebar, hierarchy, pins; `scripts/tests/test_inplace_sidebar.cjs` |
| Palette, cheatsheet | `:`, `?` | `commands` | commands; `scripts/tests/test_commands.cjs` |
| Settings, dark pages | `⌘,`, `⌥N` | `settings`, `prefs` | commands, interaction; `scripts/tests/test_commands.cjs` |
| Quick open | `⌘O` `⌘P` `⌘K` | `quickopen`, `matcher`, `library` | quickopen; `scripts/tests/test_quickopen.cjs` |
| Find in the visible pages | `/`, `n` `N` | `search` | search; `scripts/tests/test_search.cjs` |
| Browser find, `⌘F` | | `readertext`; text in `daemon/markup.py` | smoke; `scripts/tests/test_reader_text.cjs` |
| Selecting and copying | drag, `:yank` | `text`, `drag`, `textfit` | selection; `scripts/verify-reader-selection.cjs`, `scripts/tests/test_selection.cjs` |
| Text order and lines | | `daemon/pdfium_doc.py`, `daemon/markup.py` | `daemon/tests/test_text_order.py`, `daemon/tests/test_text_properties.py` |
| Copying URLs, DOIs, long IDs | `Ctrl-f`, `:finger` | `finger` | navigation; `scripts/tests/test_finger.cjs` |
| Links, references | click, Vimium `f` | `links` | navigation, Vimium |
| Scanned pages | | `ocr`; `daemon/ocr.py` | `daemon/tests/test_ocr.py`; `scripts/tests/test_ocr.cjs` |
| Save, print | `⌘S`, `⌥⌘P` | `commands`; `daemon/main.py` | extension, commands |
| Reload when a local file changes | `:livereload` | `livereload`; `daemon/catalog.py` | `scripts/verify-local-reload.sh`, extension `--local` |
| Reading at the PDF's own address | | `extension/page.js`, `extension/bridge.js`, `daemon` | extension |
| Sign-in, single-use links, sessions | | `extension/background.js`; `daemon/sources.py` | extension |
| Large arXiv papers during transfer | | `extension/arxiv.js` | extension `--landing`; `scripts/tests/test_arxiv.cjs` |
| `j` `k` and other Vimium keys | | `focus`, `scrolloff` | focus, search, Vimium |
| Library page | `/`, arrows | `assets/home.js`; `daemon/catalog.py` | `daemon/tests/test_home.py`; `scripts/tests/test_home.cjs`, `scripts/tests/test_library_search.cjs` |
| Open times, visits | `/stats` | `timing`; `daemon/opens.py`, `daemon/visits.py` | `scripts/tests/test_timing.cjs`, `daemon/tests/test_opens.py` |
