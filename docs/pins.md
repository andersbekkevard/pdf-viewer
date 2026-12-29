# Pins

A pin is a persistent return point in one document: page, normalized viewport
anchor (including horizontal position), title, section and creation time. Pins
live through `overlay-state.js` in the daemon's `state.db`. Rewritten local
files inherit pins with page numbers clamped to the new page count.

`:pin` or **Ctrl-Shift-P** drops a pin. Selected text supplies the title, folded
to one line and capped at 160 characters. Otherwise the current section and the
first twelve words of the first visible text line supply it. A toast confirms
its number and title. A tab drops at most nine pins in a document; when full,
remove one first. Numbers use the lowest free slot from 1. Existing pins never renumber; the overview
stays in creation order. There are no named sets or letter pins.

`:pin 3` jumps to pin 3; **Ctrl-Shift-O** returns to the most recently created
remaining pin. These chords avoid Vimium's unmodified letter commands and need
no exclusion-rule change. Each jump records the old viewport once, so ⌘Z returns.
`:unpin 3` removes a pin. Existing `:mark a` / `:jump a` remain independent.

`:pins` opens the third sidebar tab. Rows show number, title, section, page and
same-source page thumbnail, plus a remove button. Ctrl-J/Ctrl-K or ↑/↓ select;
Enter jumps. Numbered buttons in the page's outside margin also jump and are
Vimium-hintable. Pins never paint over the PDF text layer.

The previous `:pin` cursor-centering preference is now `:cursorpin`; Settings
still exposes it. Pins do not change that preference.

## Module contract

`createPins` in `assets/overlay-pins.js` exposes `list()`, `drop()`, `jump(n)`,
`remove(n)`, `onChange(fn)` (plus composition-only `mount()`). `list()` returns
copies in creation order. Omit `n` to jump to the newest remaining pin. The
composition root passes `pins` to the command surface for quick-open consumers.

## Two tabs at once

A pin is known by its `id`; one from before ids by its `ts`, the moment it
was dropped. The daemon
(`merge_pins` in `daemon/state.py`) and the overlay (`mergePins` in
`assets/overlay-state.js`) merge two lists by the same rule: every pin that
neither has removed stays. A pin whose number the other tab took gets the
lowest free one, so a tenth pin can appear and keeps the number 10. A removed
pin stays behind as `{"removed": id, "ts": when}`, so a tab that still lists it
cannot bring it back; the last 500 removals are kept. Titles and sections are
cut at 160 characters, so that all of it fits the 64 KB of one value.
When a local file is replaced, marks and pins that a tab of the old version sends in the next ten
minutes also go to the new one.
`scripts/tests/test_state_sync.cjs` runs random histories of three tabs
against both.

## Remaining questions

Should pins support editing titles, exporting, or cross-document lists? These
remain future decisions.
