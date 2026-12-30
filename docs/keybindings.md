# Keybindings

The overlay's full key + palette contract. The `?` cheatsheet in the
viewer is the live reference (its command list is generated from the
palette's `COMMANDS` table in `assets/overlay-commands.js`); this doc adds
the rationale — especially *what we deliberately don't bind* and why.

For the rationale on the overall keyboard strategy, see
[ADR 0003](adr/0003-keyboard-shortcuts-vimium-coexistence.md).

## Direct keys

| Key                    | Action                                                        |
|------------------------|---------------------------------------------------------------|
| `⌘.` · `⌘B`            | Toggle sidebar                                                |
| `Ctrl-j` / `Ctrl-k` · `↓` / `↑` | When the sidebar Outline or Pages tab is open, move the temporary selector; `Enter` jumps to it |
| `Ctrl-f`               | Finger visible URL / DOI / ISBN / long-ID tokens              |
| `/` · `s`              | Find in visible pages (Enter jump, `n` / `N` cycle); typed `'` and `"` also match curly quotes |
| `←` / `→` · `h` / `l`  | Outline: collapse / expand branch; Ctrl-arrows cycle tabs |
| `→` / `←`              | Next / prev page, like `e` / `q` (when the sidebar is closed; with it open they navigate the outline tree) |
| `↓` / `↑`              | Scroll the document by 60 px (the sidebar selector when the sidebar has focus) |
| `Space` / `Shift-Space` · `PageDown` / `PageUp` | Scroll one screen down / up |
| `Home` / `End`         | Top / bottom of the document |
| `e` / `q` / `E`        | Next / prev page; active text selection extends pagewise instead; `q` aliases `E`; count-prefixed (`10e` = +10, `10q` = `10E` = −10) |
| `c` / `C`              | Next / prev chapter; active browser selection + `c` selects the whole chapter; count-prefixed (`3c` = +3, `3C` = −3)    |
| `⌘+` / `⌘−` / `⌘0`     | Zoom in / out (manual, per document) / back to fit-width      |
| `⌘Z` / `⌘⇧Z`           | Back to where you were before the last jump / forward again (outline, links, `:42`, `gg`/`G`, a find match, `Home`/`End`) |
| `⌘⇧.`                  | Pin or unpin the page counter                                 |
| `:`                    | Open command palette                                          |
| `⌘O`                   | Quick open: sections (or pages) and marks of this document    |
| `⌘P`                   | Quick open: documents; the previous one is selected, so `⌘P` `Enter` goes back to it |
| `⌘K`                   | Quick open: sections, documents and commands together         |
| `⌘,`                   | Open settings (intercepts browser preferences shortcut)       |
| `⌥N`                   | Dark pages on / off, remembered for every document; open reader tabs follow. With Anders Dark Mode installed, Chrome gives Option+N to it; it asks this extension whether the tab is a reader (`docs/in-place.md`) and the reader switches its own pages |
| `?`                    | Toggle cheatsheet |
| `Esc`                  | Close quick open / palette → finger mode → settings → cheatsheet → sidebar → clear selection |

Jumps land consistently. Page jumps (`:42`, `e` / `q`, marks, thumbnails,
resume) put the page top 8 px below the viewport top. Chapter jumps
(outline clicks and `Enter`, `:chapter`, `c` / `C`, quick-open sections) go to the
outline entry's destination, so its heading sits at the viewport top.

Bare `Tab` is not a viewer command. On the PDF document surface it is
intentionally ignored so browser focus traversal does not jump between pages;
the `:` palette still uses Tab to complete, and quick open uses Tab and
Shift-Tab to move its selection.

## Quick open

A reader asks one of three things: where in this document, which document,
or what to do. Each has a key, and `⌘K` answers all three. They are one
panel (`assets/overlay-quickopen.js`): pressing the same key again closes
it, and pressing another of the three switches it in place, keeping what was
typed.

- `⌘O` opens on the current section with its neighbours visible, the outline
  hierarchy indented and page numbers on the right. Saved marks come first
  under their own heading. Digits alone offer "Go to page N" first, only when
  that page exists. A document without an outline lists its pages, labelled
  with each page's first line of text.
- `⌘P` opens on the previous document (the most recently read one other than
  this), then the rest by frecency: each session counts, halving every seven
  days (`daemon/visits.py`). Rows show the title (a `:rename`d name, else the
  PDF's metadata title, else the file name), the author or source host, and
  the saved page or page count with when it was last read. `Enter` opens it in
  this tab at the saved reading position. `⌘Enter` opens a new tab. This document is not
  listed.
- `⌘K` with nothing typed lists the previous document, the next sections from
  where the reader is, recent documents and the commands. Typing ranks
  sections, documents and commands together. Prefixes narrow it: `@`
  sections, `#` pages (`#42` or a bare number goes to that page), `>`
  commands. When no section matches, the last row offers "Find … in this
  document". The search starts at the first line on screen and wraps around.
  It can jump while later pages are still loading. If an intervening page
  is missing, the search shows progress and checks that page before choosing
  a later match. Editing the query, leaving the input or pressing Escape
  cancels the jump. Rotated lines use the browser's own search.

Typing is fuzzy: each word is matched as a subsequence, ignoring case and
diacritics, ranked higher at word starts and for consecutive letters, and
the matched characters are tinted. Section rows also match their parent
sections' titles.

In the panel: `↓` / `↑`, `Ctrl-j` / `Ctrl-k`, `Ctrl-n` / `Ctrl-p` and
`Tab` / `Shift-Tab` move; `Enter` commits; `⌘Enter` opens a document, or this
document at a section or page, in a new tab; `Esc`, a click outside or focus
leaving the field (Vimium's `Esc`) closes. The footer shows only the keys that
apply.

Moving the selection to a section, page, pin or mark previews it: the document
behind the panel scrolls so the target sits just below the panel (a destination
with a point lands its heading there, a pin its own place; one without, its
page top). A
preview records no history. Closing without a commit returns to the exact
scroll position; `Enter` returns there first and then jumps, so the jump is
one `⌘Z` entry like any other.

`⌘O` and `⌘P` are the browser's open-file and print shortcuts; the overlay
takes them in the capture phase from any focus, as it does `⌘K` and `⌘,`.
`⌥⌘P` (Chrome's "Print Using System Dialog") and `:print` open `/print?hash=`
in a new tab: the original PDF in the browser's viewer, with the print dialog
open. Printing the viewer page itself, from the browser's menu, leaves the
controls out but prints only the pages whose images are loaded.
`⌘` chords are not Vimium keys, so none of this needs an exclusion rule.

## Home page

`localhost:7435/` is the library: every cached document, recent and frequent
first, with a search field focused on load (same all-terms rule as `:open`).
Pasting an http(s) URL or an absolute/`~` path offers to open it in the reader.
In the field: `↓` / `↑` · `Ctrl-j` / `Ctrl-k` move, `Enter` opens, `⌘Enter`
(or `Ctrl-Enter`) opens in a new tab, `Esc` clears, then blurs. Outside the
field the page binds only `/` (focus search), the arrows, `Ctrl-j` / `Ctrl-k`
and `Enter`; every row, copy button and "Original" link is a real element, so
Vimium's `f` hints reach them. No overlay key leads here; use the address bar.

## Command palette

Enter runs the highlighted match. A full name or alias highlights its own
command, also when other commands start with the same letters; `:n` and `:p`
alone highlight `:next` and `:prev`.

| Command                      | Action                                                                           |
|------------------------------|----------------------------------------------------------------------------------|
| `:42`                        | Goto page 42                                                                     |
| `:page 42` / `:p 42`         | Same as `:42`                                                                    |
| `:chapter <name>`            | Jump to outline chapter; Tab completes against sidebar (case-insensitive substring) |
| `:next` / `:prev`            | Next / previous chapter (or reset to current-chapter start if deep into it)      |
| `:mark <a-z>`                | Persistent bookmark of current page (stored by the daemon per document)                     |
| `:jump <a-z>`                | Jump to a saved mark                                                             |
| `:clear <a-z>`               | Delete a saved mark                                                              |
| `:open <doc>` / `:o`         | Switch to another cached doc; completes against `/library` (visits-sorted)       |
| `:rename <name>` / `:rn`     | Rename this PDF (the name `:open` and quick open show and match). Tab fills current |
| `:path` / `:link`            | Copy this PDF's recorded source URL or local path to clipboard                   |
| `:download` | Save the original PDF file, including local and signed-in PDFs |
| `:print`                     | Print the original PDF from a new tab (`⌥⌘P`; `⌘P` is quick open) |
| `:disable` / `:native`       | Open this PDF in the native browser PDF viewer and disable custom-viewer redirects for this entry |
| `:cursorpin`                 | Toggle cursor pin-to-center                                                             |
| `:scrolloff 25` / `:so 25`   | Set scrolloff band to 25 % (0–50)                                                |
| `:case`                      | Toggle case-sensitive `/` search                                                 |
| `:zoom N` / `:zoom auto`     | Manual page zoom for this document, or back to fit-width                         |
| `:delete confirm`            | Wipe this PDF's cache entry and open the original                                |
| `:yank <kind>` / `:y <kind>` | Copy `ref` (default), `quote`, `page`, `chapter` or `document` |
| `:back` / `:forward`         | Undo / redo the last jump (`⌘Z` / `⌘⇧Z`)                                         |
| `:dark`                      | Toggle dark pages, like `⌥N` (also in Settings)                                  |
| `:finger` / `:f`             | Hint visible URL / DOI / ISBN / long-ID tokens; exact hint copies token          |
| `:counter` / `:num`          | Pin or unpin the counter. By default it appears when the page number changes, then fades. `:counter brief` switches from pinned to brief or toggles this feedback. |
| `:set`                       | Open Settings modal                                                              |
| `:help` / `:h`               | Open cheatsheet                                                                  |

`:yank quote` copies the selection, its reference and a link to its first
page. A web PDF's link includes its full query, even while the library is
loading. Check signed links for access tokens before sharing a quote.

Count-prefix bindings are `e` / `q` / `E` (page step) and `c` / `C` (chapter
step). Digits buffer for 1.5 s or until a non-digit/non-motion key
cancels. Bare `C` preserves the prev-chapter threshold (mid-section
`C` backtracks to the section start); multi-step `NC` skips that rule.
Every other numeric-argument command lives in the palette — no general
`[N]<key>` parser.

When the browser has a non-collapsed text selection, `e` / `q` / `E`
stop being viewport jumps and instead move the selection's focus end by
pages while leaving the anchor fixed. Forward motion lands at the start
of the target page; backward motion lands at the end.

With a non-collapsed browser text selection, bare `c` selects the entire
outline chapter containing the selection focus. `C` keeps its existing
previous-chapter navigation behavior.

Finger mode uses only keys already in the Vimium pass-through list:
`e s q c h l n`. If more than seven visible targets exist, hints become
two or more letters from that same alphabet. `Backspace` edits the typed
prefix; `Esc` exits without copying.

Actions that change nothing visible (a copy, a mark, a rename, a jump back, a
failure) confirm themselves with a one-line toast at the bottom of the page.

## Permanently rejected (Vimium conflicts)

These keys are reserved by Vimium bindings we use daily. They must
never become overlay shortcuts.

- `n`, `p`, `o`, `]]`, `[[`, `m`, `'`, `gs`, `ge`, `gg`, `G`, `H`, `L`,
  `gt`, `gT`, `zi` / `zo` / `z0`, `r` / `R`
- `gp` — contains `p`
- `gn` — contains `n`
- `go` — contains `o`
- `g?` — the reader already has `?` for help
- `g<letter>` for toggles — "wrong letter family"; toggles live in the
  palette instead

When tempted to add a new keybinding, add a palette command instead.
That's the escape hatch.

## Proposed (not implemented)

- `}` / `{` — next / previous chapter (outline walk). Currently in the
  palette as `:next` / `:prev`; the unshifted bracket keys are free.
- `zz` — recenter selection on pin.

## Vimium setup

For local PDFs, open Chrome’s extensions page and enable **Allow access to
file URLs** in **Details** for both **Vimium** and **Anders PDF Viewer**. Chrome
grants this permission per extension. The reader can otherwise mount at
`file://` while Vimium’s keyboard handlers are absent. Reopen the PDF after
changing permissions.

**Anders Vimium** recognizes the reader when its page counter is mounted.
No PDF rules are needed. Remove any old PDF-specific localhost and `*#page=*`
rules to keep them from changing ordinary pages. The reader's keys take
precedence over partial site rules in normal mode. A fully disabled site
stays disabled. Vimium handles hints, visual selection and key sequences.
In the document scroller a tap such as `d` finishes its full distance promptly
on release. Holding a key keeps the usual acceleration. The sidebar and
other pages keep Vimium's usual scroll timing.

`ma` bookmarks the current PDF page. Both `'a` and backtick followed by
`a` jump to it. These are the same per-document bookmarks as `:mark a` and
`:jump a`. Lowercase letters a through z work. A custom apostrophe binding
takes precedence. Shifted global marks still belong to Vimium.

**Stock Vimium** needs two exclusion rules in Options, both with the keys
`: ? s / n N h l e q E c C 0 1 2 3 4 5 6 7 8 9`:

| Pattern | For |
|---|---|
| `*#page=*` | a PDF read at its own address, which carries a `#page=<n>` fragment (`docs/in-place.md`) |
| `https?://localhost:7435/*` | the daemon's own pages |

The first pattern also matches ordinary pages containing `#page=`.
Use `:mark` and `:jump` for PDF bookmarks with stock Vimium.

- The localhost pattern needs the scheme and the trailing `/*`. Vimium
  matches the whole URL, so a bare `localhost:7435` matches nothing; for the
  same reason the fragment pattern needs both `*`.
- Do not list `<c-f>`. Vimium reads the keys as single characters, so
  `<c-f>` passes `<`, `c`, `-`, `f` and `>` through, and plain `f` stops
  opening link hints. Vimium does not bind Ctrl-f, so the overlay's finger
  mode gets it without a rule.

### Local-file live reload

`:livereload` toggles watching local PDF saves; `:livereload on` and
`:livereload off` set it explicitly. This is a global overlay preference
(default on), stored through `overlay-prefs.js`. It introduces no direct key
binding and does not claim any Vimium key.

## Persistent return pins and outline hierarchy

`Ctrl-Shift-P` drops a return pin; `Ctrl-Shift-O` jumps to the newest remaining
pin. Neither needs an extra Vimium pass key. `:pin` drops, `:pin N` jumps,
`:unpin N` removes and `:pins` opens the Pins tab. See [pins.md](pins.md).
The old cursor-centering toggle is `:cursorpin` (also in Settings).

In Outline, `h`/`l` or `←`/`→` collapse/expand the selected branch. Left on a
closed branch selects its parent; right on an open branch selects its first
child. `Ctrl-←`/`Ctrl-→` cycle Outline, Pages and Pins; their tab buttons are
also clickable/hintable. All three panels use Ctrl-J/Ctrl-K or ↑/↓ and Enter.
Below the second level starts collapsed, the current entry's ancestors open
automatically, and disclosure choices are remembered per document in state.db.

## Page feedback and zoom

The counter shows the current page and total at the top center when the
page covering most of the view changes. Opening a document or scrolling
within one page keeps it hidden. Each turn restarts the 1.1 second timer.
Then it fades over 180 ms, or disappears immediately with reduced motion.
Numbered jumps go straight to the requested page, even a few pages away.

`⌘⇧.` or `:counter` pins the counter with the chapter name. Hover for the
deeper section. Click to open Pages. `:counter brief` switches from pinned
to temporary feedback and toggles it when unpinned. Both choices are also
in Settings.

Pinching zooms the paper under the pointer. Pinch and `⌘+` / `⌘−` share
one saved page scale. The reader checks the current display scale on
each movement, so the pinch distance stays consistent when moving a tab
between screens. `⌘0` restores automatic fit after either. The sidebar,
its button and the page counter stay at their screen size. Keyboard zoom uses the symbol
from the active keyboard layout on each press, so a key labeled `+` on a
Norwegian keyboard still zooms in when it occupies the US minus position.

## Downloading the PDF

`:download` saves the original PDF bytes backing the current reader, with a
`.pdf` filename. It works for local files, public URLs and signed-in PDFs
already fetched by the viewer. It does not save the HTML/text surface that
Chrome sees at the PDF's address. It adds no direct keybinding.
