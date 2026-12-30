"""PDFium access for the reader: page sizes, outline, text lines and rasters.

Everything here is a plain function of a PDF path, safe to run in a worker
process (PDFium is not thread-safe, so the daemon never calls it from its
request threads). Coordinates leave this module in *page px*: top-left origin,
1 PDF point = 1 px, page rotation and crop box already applied. That is the
unit of a `.pf` page frame in the reader shell.

Text model. A page is a list of positioned lines. Geometric ordering is
experimental until it passes the corpus copy/find fidelity gates. A line is a
list of segments; a segment is a run of characters with no large horizontal
gap, carrying the exact width it occupies on the page. The browser lays the
segment out in a fallback font and fits it to that width, so selection and
find highlights land on the rastered glyphs without any embedded font.
"""
from __future__ import annotations

import concurrent.futures
import ctypes
import functools
import io
import itertools
import logging
import math
import os
import re
import statistics
import struct
import unicodedata
from typing import NamedTuple

import cython
from zlib_ng import zlib_ng as zlib
if cython.compiled:
    from cython.cimports.libc.stdint import uintptr_t
    from cython.cimports.pdfium_text_bindings import ScanAPI, ScanRect, build_source_sha, scan_api
    from cython.cimports.pdfium_text_bindings import TitleAPI, TitleMatrix, title_api

import pypdfium2 as pdfium
import pypdfium2.raw as raw

log = logging.getLogger("pdfv.pdfium")

# What pypdfium2 raises for a damaged object of an otherwise readable PDF: the
# object is left out. Anything else is a mistake in this code, and shows.
BAD_OBJECT = (pdfium.PdfiumError, ArithmeticError, LookupError, ValueError)

# A horizontal gap wider than this many line heights starts a new segment
# (table columns, a running head and its page number). Word spaces in
# justified text stay well below it.
SEGMENT_GAP_EM = 1.0
# Characters whose centre leaves the line by more than this many line heights
# belong to another line, even when PDFium reports no line break.
LINE_DRIFT_EM = 0.7
GEOMETRIC_TEXT_ORDER = os.environ.get("PDF_VIEWER_GEOMETRIC_TEXT_ORDER") == "1"
# Part of the stamp on stored OCR results, which leave out text the page
# already has. Redoing them takes minutes per book, so this changes by hand,
# only when that text changes for scans (tests/test_versions.py asks).
OCR_TEXT_VERSION = 9 if GEOMETRIC_TEXT_ORDER else 7

# The text layer is laid out in a fallback font and fitted to each segment's
# width. The closer the fallback's proportions are to the document's font, the
# closer a highlight sits to the glyphs inside a line, so each line names a
# generic family and style. PDF font flags are unreliable (TeX fonts rarely
# set "serif"), so the font's name decides first.
_MONO_RE = re.compile(r"mono(?!type)|courier|cm(i|sl)?tt|sftt|lmtt|consol|menlo|typewriter|inconsolata|firacode|sourcecode", re.I)
_SERIF_RE = re.compile(
    r"times|nimbusrom|cmr\d|cmbx|cmti|cmsl|cmmi|cmsy|cmex|cmcsc|sfrm|sfbx|sfti|sfrb|sfsl|lmroman|lmr\d|serif|georgia|garamond"
    r"|minion|palatin|bookman|charter|utopia|cambria|caslon|baskerv|libertine|stix|century|didot|bodoni|mtsy|mtmi", re.I)
_SANS_RE = re.compile(r"sans|helvet|arial|myriad|calibri|verdana|tahoma|gothic|grotesk|roboto|inter\b|cmss|sfss|lmsans", re.I)
_BOLD_RE = re.compile(r"bold|black|heavy|cmbx|sfbx|sfrb|demi|medi$", re.I)
_ITALIC_RE = re.compile(r"(?<!dig)(?<!cap)ital|obli|cmti|cmitt|cmsl|cmmi|sfti|sfsl|-it$", re.I)


def font_style(name: str, flags: int, weight: int) -> str:
    """Fallback font for a PDF font: letters from "m" (monospace), "s" (serif),
    "b" (bold) and "i" (italic); the empty string is upright sans-serif."""
    out = ""
    if _MONO_RE.search(name) or flags & 1:
        out += "m"
    elif _SANS_RE.search(name):
        pass
    elif _SERIF_RE.search(name) or flags & 2:
        out += "s"
    if weight >= 600 or _BOLD_RE.search(name):
        out += "b"
    if flags & 64 or _ITALIC_RE.search(name):
        out += "i"
    return out


@functools.lru_cache(maxsize=6)
def _open(path: str, mtime_ns: int, size: int) -> pdfium.PdfDocument:
    del mtime_ns, size  # cache key only: a replaced file is reopened
    return pdfium.PdfDocument(path)


def _doc_key(path: str) -> tuple[str, int, int]:
    stat = os.stat(path)
    return path, stat.st_mtime_ns, stat.st_size


def open_document(path: str) -> pdfium.PdfDocument:
    return _open(*_doc_key(path))


def warm_standard_fonts():
    """Initialize PDFium's process-local system font lookup on macOS.

    Even a page with embedded fonts can use a standard font for the
    publisher's margin stamp. Load a stock face on an empty document
    during worker startup. Never open a library document for warmup.
    """
    try:
        with pdfium.PdfDocument.new() as pdf:
            font = raw.FPDFText_LoadStandardFont(pdf, b"Times-Roman")
            if font:
                raw.FPDFFont_Close(font)
    except Exception:  # optional: a failed warmup must not break the process pool
        log.warning("font warmup failed", exc_info=True)


def _wake_pdf() -> bytes:
    text = b"".join(b"BT /F 11 Tf 40 %d Td (The quick brown fox, line %d.) Tj ET\n" % (780 - 14 * i, i)
                    for i in range(50))
    parts = (b"<</Type/Catalog/Pages 2 0 R>>", b"<</Type/Pages/Kids[3 0 R]/Count 1>>",
             b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F 5 0 R>>>>>>",
             b"<</Length %d>>stream\n%sendstream" % (len(text), text),
             b"<</Type/Font/Subtype/Type1/BaseFont/Times-Roman>>")
    body = b"".join(b"%d 0 obj%sendobj\n" % (i, part) for i, part in enumerate(parts, 1))
    return b"%PDF-1.4\n" + body + b"trailer<</Root 1 0 R>>\n%%EOF\n"


def wake() -> None:
    """Touch what a page needs in this process: PDFium, text, encoder.

    An idle worker's memory is compressed or swapped out by the system, and
    the first task then waits for all of it. Never opens a library document.
    """
    try:
        with pdfium.PdfDocument(_wake_pdf()) as pdf:
            page = pdf[0]
            try:
                _page_lines(page, _device_affine(page, 612, 792))
            finally:
                page.close()
            _render(pdf, 0, 1632, "png", None)
    except Exception:  # optional, like the font warmup
        log.warning("worker warmup failed", exc_info=True)


@functools.lru_cache(maxsize=6)
def _affines(path: str, mtime_ns: int, size: int) -> dict[int, tuple]:
    """Page index → page-space-to-page-px affine, per document and worker.

    A link's target page must be loaded to get its transform, and loading
    a page parses its content, so every transform is computed once."""
    del path, mtime_ns, size
    return {}


def _page_affine(key: tuple[str, int, int], index: int, page: pdfium.PdfPage | None = None) -> tuple:
    cache = _affines(*key)
    affine = cache.get(index)
    if affine is None:
        if page is not None:
            affine = _device_affine(page, *page.get_size())
        else:
            target = _open(*key)[index]
            try:
                affine = _device_affine(target, *target.get_size())
            finally:
                target.close()
        cache[index] = affine
    return affine


def page_sizes(path: str, start: int = 0, stop: int | None = None) -> list[tuple[float, float]]:
    pdf = open_document(path)
    return [pdf.get_page_size(i) for i in range(start, len(pdf) if stop is None else stop)]


def metadata(path: str) -> dict:
    """Document information in meta.json's keys (see scripts/extract-meta.py):
    title, author, subject, keywords, producer, creator and pages, and the
    title printed on the first page (`heading`, None when there is none).
    Empty fields are left out."""
    pdf = open_document(path)
    out: dict = {}
    try:
        info = pdf.get_metadata_dict(skip_empty=True)
    except BAD_OBJECT:
        info = {}
    for source, key in (("Title", "title"), ("Author", "author"), ("Subject", "subject"),
                        ("Keywords", "keywords"), ("Producer", "producer"), ("Creator", "creator")):
        value = str(info.get(source, "")).strip()
        if value:
            out[key] = value
    out["pages"] = len(pdf)
    out["heading"] = heading(path)
    return out


# ----------------------------------------------------------------------------
# What a document is called and what it looks like (tab title and icon)
# ----------------------------------------------------------------------------

# A first-page heading that is a section, a caption or a running head, not the
# work's title. A year before the words is part of the title.
_NOT_A_TITLE = re.compile(r"^(?!(19|20)\d\d\s)(\d+(\.\d+)*\.?\s|\([a-z]\)\s|(abstract|contents|introduction|preface)$)", re.I)
_SMALL_WORDS = {"a", "an", "and", "as", "at", "but", "by", "for", "from", "in", "into", "of", "on",
                "or", "the", "to", "via", "vs", "with"}


@cython.locals(i=cython.int, count=cython.int, code=cython.uint, low=cython.uint, scale=cython.double,
               a=cython.double, b=cython.double, c=cython.double,
               d=cython.double, e=cython.double, f=cython.double)
def _sized_lines(page: pdfium.PdfPage) -> list[tuple[float, float, str]]:
    """Upright text lines of a page as (font size, top in page px, text).
    The size is the font size times the text matrix's scale, so a title set
    with a scaled matrix counts at the size it is drawn."""
    a, b, c, d, e, f = _device_affine(page, *page.get_size())
    textpage = page.get_textpage()
    try:
        handle = textpage.raw
        if cython.compiled:
            # Use the same PDFium calls without crossing ctypes four times
            # per character on the critical path to the first page.
            api = cython.declare(TitleAPI, title_api(
                ctypes.cast(raw.FPDFText_GetUnicode, ctypes.c_void_p).value,
                ctypes.cast(raw.FPDFText_GetMatrix, ctypes.c_void_p).value,
                ctypes.cast(raw.FPDFText_GetFontSize, ctypes.c_void_p).value,
                ctypes.cast(raw.FPDFText_GetCharBox, ctypes.c_void_p).value))
            address = cython.declare(uintptr_t, ctypes.cast(handle, ctypes.c_void_p).value)
            ptr = cython.declare(cython.p_void, cython.cast(cython.p_void, address))
            transform = cython.declare(TitleMatrix)
            x0 = cython.declare(cython.double)
            x1 = cython.declare(cython.double)
            y0 = cython.declare(cython.double)
            y1 = cython.declare(cython.double)
        else:
            matrix = raw.FS_MATRIX()
            left, right, bottom, top = (ctypes.c_double() for _ in range(4))
        out: list[tuple[float, float, str]] = []
        chars: list[str] = []
        sizes: list[float] = []
        tops: list[float] = []

        def flush() -> None:
            text = re.sub(r"\s+", " ", "".join(chars)).strip()
            if text and sizes:
                out.append((statistics.median(sizes), min(tops) if tops else 0.0, text))
            chars.clear(), sizes.clear(), tops.clear()

        broken = False   # PDFium's marker for a line-end hyphen, which no line break follows
        count = raw.FPDFText_CountChars(handle)
        for i in range(count):
            if broken:
                flush()
                broken = False
            code = api.unicode_at(ptr, i) if cython.compiled else raw.FPDFText_GetUnicode(handle, i)
            if code in (0x0A, 0x0D):
                flush()
                continue
            if code in (0xFFFE, 0x02):
                code = 0x2D
                broken = True
            if 0xD800 <= code <= 0xDBFF and i + 1 < count:   # as in _page_lines
                low = api.unicode_at(ptr, i + 1) if cython.compiled else raw.FPDFText_GetUnicode(handle, i + 1)
                if 0xDC00 <= low <= 0xDFFF:
                    code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
            if code < 0x20 or code == 0xFFFF or 0xD800 <= code <= 0xDFFF:
                continue
            ch = chr(code)
            chars.append(ch)
            if ch.isspace():
                continue
            scale = 1.0
            if cython.compiled:
                if api.matrix(ptr, i, cython.address(transform)):
                    if (abs(b * transform.a + d * transform.b) > 1e-3
                            or abs(a * transform.c + c * transform.d) > 1e-3):
                        continue
                    scale = math.sqrt(abs((a * transform.a + c * transform.b) * (b * transform.c + d * transform.d)))
                sizes.append(round(api.size(ptr, i) * scale, 1))
                if api.box(ptr, i, cython.address(x0), cython.address(x1), cython.address(y0), cython.address(y1)):
                    tops.append(min(b * x0, b * x1) + min(d * y0, d * y1) + f)
                continue
            if raw.FPDFText_GetMatrix(handle, i, matrix):
                if abs(b * matrix.a + d * matrix.b) > 1e-3 or abs(a * matrix.c + c * matrix.d) > 1e-3:
                    continue  # rotated: arXiv's margin stamp, axis labels
                scale = math.sqrt(abs((a * matrix.a + c * matrix.b) * (b * matrix.c + d * matrix.d)))
            sizes.append(round(raw.FPDFText_GetFontSize(handle, i) * scale, 1))
            if raw.FPDFText_GetCharBox(handle, i, left, right, bottom, top):
                tops.append(min(b * left.value, b * right.value) + min(d * bottom.value, d * top.value) + f)
        flush()
        return out
    finally:
        textpage.close()


def _title_case(text: str) -> str:
    """An all-capitals title in title case ("Fork-and-Flush", "X-Ray")."""
    parts = re.split(r"([\s\-\u2010-\u2014/]+)", text.lower())
    return "".join(part if not part or (i and part in _SMALL_WORDS) or not part[0].isalnum()
                   else part[:1].upper() + part[1:] for i, part in enumerate(parts))


def heading(path: str) -> str | None:
    """The title printed on the first page: the largest text in its top 60 %,
    clearly larger than the body, possibly over several lines. None when the
    page has no such heading (a homework sheet set in one size)."""
    return _heading(open_document(path))


def _heading(pdf: pdfium.PdfDocument) -> str | None:
    if len(pdf) == 0:
        return None
    page = pdf[0]
    try:
        limit = page.get_height() * 0.6
        lines = [line for line in _sized_lines(page) if re.search(r"[^\W\d_]{2}", line[2])]
    finally:
        page.close()
    if not lines:
        return None
    body = statistics.median(size for size, _, _ in lines)
    top = [line for line in lines if line[1] <= limit]
    if not top:
        return None
    biggest = max(size for size, _, _ in top)
    if biggest < body * 1.15:
        return None
    block = sorted((line for line in top if line[0] >= biggest * 0.95), key=lambda line: line[1])
    parts = [block[0]]
    for line in block[1:]:
        if line[1] - parts[-1][1] > biggest * 2.2:
            break
        parts.append(line)
    text = ""
    for _, _, part in parts:
        if text.endswith("-"):
            # "Learning-" before "Accelerated" is two words, not a broken one,
            # and nobody breaks a word before its last letter ("no-z").
            kept = part[0].isupper() and not text.isupper() or not part[1:2].isalpha()
            text = text + part if kept else text[:-1] + part
        else:
            text = text + " " + part if text else part
    text = text.strip(" :")
    if not 3 <= len(text) <= 240 or _NOT_A_TITLE.match(text):
        return None
    letters = [ch for ch in text if ch.isalpha()]
    if len(letters) > 8 and sum(ch.isupper() for ch in letters) > 0.7 * len(letters):
        text = _title_case(text)
    return text


# Figure candidates: what a figure is drawn with. Form XObjects are how
# \includegraphics places a PDF figure.
_FIGURE_OBJECTS = (raw.FPDF_PAGEOBJ_IMAGE, raw.FPDF_PAGEOBJ_PATH, raw.FPDF_PAGEOBJ_SHADING, raw.FPDF_PAGEOBJ_FORM)
FIGURE_PAGES = 4


def _figure_box(page: pdfium.PdfPage) -> tuple[float, float, float, float] | None:
    """The largest figure on a page, in page px, or None.

    Top-level graphics objects are merged when they touch (within 6 px);
    rules and single boxes are not figures, and neither is a region dense
    with text (a shaded text box, a slide's title bar)."""
    width, height = page.get_size()
    affine = _device_affine(page, width, height)
    boxes = []
    for obj in page.get_objects(max_depth=0):
        if obj.type not in _FIGURE_OBJECTS:
            continue
        try:
            x, y, w, h = _box(affine, *obj.get_bounds())
        except BAD_OBJECT:
            continue
        x0, y0, x1, y1 = max(0.0, x), max(0.0, y), min(width, x + w), min(height, y + h)
        if x1 - x0 < 3 or y1 - y0 < 3:
            continue  # rules, hairlines
        if (x1 - x0) * (y1 - y0) > 0.5 * width * height:
            continue  # backgrounds, a page wrapped in one form
        boxes.append([x0, y0, x1, y1, 1, obj.type in (raw.FPDF_PAGEOBJ_IMAGE, raw.FPDF_PAGEOBJ_FORM)])
    pad = 6.0
    merged = True
    while merged:
        merged = False
        out: list[list] = []
        for b in boxes:
            for o in out:
                if b[0] <= o[2] + pad and o[0] <= b[2] + pad and b[1] <= o[3] + pad and o[1] <= b[3] + pad:
                    o[0], o[1], o[2], o[3] = min(o[0], b[0]), min(o[1], b[1]), max(o[2], b[2]), max(o[3], b[3])
                    o[4] += b[4]
                    o[5] = o[5] or b[5]
                    merged = True
                    break
            else:
                out.append(b)
        boxes = out
    candidates = [b for b in boxes
                  if b[2] - b[0] > 0.2 * width and b[3] - b[1] > 0.08 * height
                  and (b[2] - b[0]) * (b[3] - b[1]) > 0.04 * width * height and (b[5] or b[4] >= 4)]
    if not candidates:
        return None
    textpage = page.get_textpage()
    try:
        chars = []
        rect = raw.FS_RECTF()
        for i in range(raw.FPDFText_CountChars(textpage.raw)):
            if raw.FPDFText_GetLooseCharBox(textpage.raw, i, rect):
                x, y, _, _ = _box(affine, rect.left, rect.bottom, rect.right, rect.top)
                chars.append((x, y))
    finally:
        textpage.close()
    best = None
    for b in candidates:
        area = (b[2] - b[0]) * (b[3] - b[1])
        inside = sum(1 for x, y in chars if b[0] <= x <= b[2] and b[1] <= y <= b[3])
        # Body text is about one character per 60 px²; a plot's labels are
        # sparser than one per 120 px².
        if inside * 120 > area:
            continue
        if best is None or area > (best[2] - best[0]) * (best[3] - best[1]):
            best = b
    return tuple(best[:4]) if best else None


def figure_icon(path: str, size: int = 64) -> bytes | None:
    """A square PNG cut from the document's first figure (within the first
    FIGURE_PAGES pages), for the tab icon; None when there is no figure.
    The square is the centre of the figure at its shorter side, so a wide
    plot shows its middle panel rather than shrinking to a strip."""
    pdf = open_document(path)
    for index in range(min(FIGURE_PAGES, len(pdf))):
        page = pdf[index]
        try:
            box = _figure_box(page)
            if box is None:
                continue
            x0, y0, x1, y1 = box
            side = min(x1 - x0, y1 - y0)
            cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
            scale = size * 2 / side
            bitmap = page.render(scale=scale, may_draw_forms=False)
            try:
                image = bitmap.to_pil().convert("RGB")
            finally:
                bitmap.close()
            crop = image.crop((round((cx - side / 2) * scale), round((cy - side / 2) * scale),
                               round((cx + side / 2) * scale), round((cy + side / 2) * scale)))
            crop = crop.resize((size, size), resample=3)  # bicubic
            # Figures are mostly white; at 16 px their colour is what tells
            # one tab from the next.
            from PIL import ImageEnhance
            crop = ImageEnhance.Color(crop).enhance(1.5)
            buffer = io.BytesIO()
            crop.save(buffer, format="PNG", optimize=True)
            return buffer.getvalue()
        finally:
            page.close()
    return None


def outline(path: str) -> list[dict]:
    """Bookmarks in document order: {level, title, page (1-based), x, y}.

    x and y are page px from the top-left corner, or None when the
    destination names no position.
    """
    return _outline(open_document(path), _doc_key(path))


def _dest_points(dest) -> list[tuple[float | None, float | None]]:
    """What a destination shows at the top of the window, in page space: a
    point, or two opposite corners of a box. Empty when it names only the page.
    A coordinate it leaves open is None (the page's own edge)."""
    has_x, has_y, has_zoom = ctypes.c_int(), ctypes.c_int(), ctypes.c_int()
    x, y, zoom = ctypes.c_float(), ctypes.c_float(), ctypes.c_float()
    if raw.FPDFDest_GetLocationInPage(dest, has_x, has_y, has_zoom, x, y, zoom):
        left = float(x.value) if has_x.value and math.isfinite(x.value) else None
        top = float(y.value) if has_y.value and math.isfinite(y.value) else None
        return [] if left is None and top is None else [(left, top)]
    # The call above answers for /XYZ only. Journal publishers and Acrobat
    # often name a section by its height alone (/FitH) or by a box (/FitR).
    count, values = ctypes.c_ulong(), (raw.FS_FLOAT * 4)()
    view = raw.FPDFDest_GetView(dest, count, values)
    if view in (raw.PDFDEST_VIEW_FITH, raw.PDFDEST_VIEW_FITBH) and count.value >= 1:
        # PDFium reads an open (null) height as 0, the foot of the page.
        top = float(values[0])
        return [(None, top)] if top and math.isfinite(top) else []
    if view == raw.PDFDEST_VIEW_FITR and count.value >= 4:
        left, bottom, right, top = map(float, values)
        if all(map(math.isfinite, (left, bottom, right, top))):
            return [(left, top), (right, bottom)]
    return []


def _outline(pdf: pdfium.PdfDocument, key: tuple[str, int, int] | None = None,
             like: tuple | None = None) -> list[dict]:
    out = []
    try:
        items = list(pdf.get_toc(max_depth=12))
    except BAD_OBJECT:
        return out
    named = []
    without_page: list[int] = []  # levels of the bookmarks above this one that are left out
    for item in items:
        # The children of one that names no page (a "Part I" above its
        # chapters) take its place, not one under the bookmark before it.
        while without_page and without_page[-1] >= item.level:
            without_page.pop()
        level = item.level - len(without_page)
        without_page.append(item.level)
        try:
            action = raw.FPDFBookmark_GetAction(item)
            if action and raw.FPDFAction_GetType(action) in _ELSEWHERE:
                continue
            title = item.get_title()
            dest = item.get_dest()
            index = dest.get_index() if dest is not None else None
            if index is None or index < 0 or index >= len(pdf):
                continue
            named.append((index, _dest_points(dest)))
            out.append({"level": level, "title": title or "", "page": index + 1, "x": None, "y": None})
            without_page.pop()
        except BAD_OBJECT:
            continue
    affines = _outline_affines(pdf, key, [index for index, points in named if points], like)
    for entry, (index, points) in zip(out, named, strict=True):
        if points:
            entry["x"], entry["y"] = _page_px(affines[index], points)
    return out


def _page_px(affine: tuple, points: list) -> tuple[float | None, float | None]:
    """The top-left corner of a destination's points in page px, for an
    upright page (x, height − y). On a page turned a quarter the axes swap, so
    a coordinate that depends on the one left open stays open too."""
    a, b, c, d, e, f = affine
    turned = abs(a) < abs(b)
    x, y = points[0]
    across, down = (y, x) if turned else (x, y)
    return (None if across is None else max(0.0, min(a * (x or 0.0) + c * (y or 0.0) + e for x, y in points)),
            None if down is None else max(0.0, min(b * (x or 0.0) + d * (y or 0.0) + f for x, y in points)))


def _outline_affines(pdf: pdfium.PdfDocument, key, indices: list[int], like: tuple | None = None) -> dict[int, tuple]:
    """Page index → page-space-to-page-px affine for the bookmarks' pages.

    Only a loaded page tells its crop box and rotation, and loading every
    target of a book would hold up its first page. Pages of one size are
    almost always made alike, so load the first and last target of each
    size, and the others only when those two are cropped or rotated.
    Without a key (a partly received file) no page is loaded: those of the
    size of `like`, (size, affine) of the page that is shown, are made like it.
    """
    sizes = {index: pdf.get_page_size(index) for index in indices}
    affines = {index: (1.0, 0.0, 0.0, -1.0, 0.0, height) for index, (_, height) in sizes.items()}
    if key is None:
        if like is not None:
            affines.update((index, like[1]) for index, size in sizes.items() if size == like[0])
        return affines
    groups: dict[tuple, list[int]] = {}
    for index, (width, height) in sizes.items():
        groups.setdefault((round(width), round(height)), []).append(index)
    for group in groups.values():
        samples = {group[0], group[-1]}
        plain = True
        for index in samples:
            exact = _page_affine(key, index)
            plain = plain and all(abs(a - b) < 0.01 for a, b in zip(exact, affines[index], strict=True))
        if not plain:
            for index in group:
                affines[index] = _page_affine(key, index)
    return affines


# ----------------------------------------------------------------------------
# Text
# ----------------------------------------------------------------------------

def _device_affine(page: pdfium.PdfPage, width: float, height: float):
    """Page space → page px as (a, b, c, d, e, f): x' = a·x + c·y + e."""
    scale = 1000
    sx, sy = int(round(width * scale)), int(round(height * scale))
    x = ctypes.c_int()
    y = ctypes.c_int()

    def to_device(px: float, py: float) -> tuple[float, float]:
        raw.FPDF_PageToDevice(page, 0, 0, sx, sy, 0, px, py, x, y)
        return x.value / scale, y.value / scale

    ox, oy = to_device(0, 0)
    ax, ay = to_device(100, 0)
    bx, by = to_device(0, 100)
    return ((ax - ox) / 100, (ay - oy) / 100, (bx - ox) / 100, (by - oy) / 100, ox, oy)


def _is_rtl(text: str) -> bool:
    if text.isascii():
        return False
    strong = [unicodedata.bidirectional(ch) for ch in text]
    rtl = sum(1 for c in strong if c in ("R", "AL"))
    ltr = sum(1 for c in strong if c == "L")
    return rtl > ltr


def _direction(boxed: list[tuple]) -> int:
    """Dominant advance direction of a line: 0 → +x, 1 → +y, 2 → −x, 3 → −y."""
    if len(boxed) < 2:
        return 0
    votes = [0, 0, 0, 0]
    for a, b in itertools.pairwise(boxed):
        ax0, ay0, ax1, ay1 = a[1:5]
        bx0, by0, bx1, by1 = b[1:5]
        dx = (bx0 + bx1) / 2 - (ax0 + ax1) / 2
        dy = (by0 + by1) / 2 - (ay0 + ay1) / 2
        if abs(dx) >= abs(dy):
            votes[0 if dx >= 0 else 2] += 1
        else:
            votes[1 if dy >= 0 else 3] += 1
    return max(range(4), key=lambda k: votes[k])


def _to_local(direction: int, box: tuple[float, float, float, float]):
    """Rotate a device box into a frame where the line advances along +x."""
    x0, y0, x1, y1 = box
    if direction == 0:
        return x0, y0, x1, y1
    if direction == 1:   # advancing down the page: local x = y, local y = −x
        return y0, -x1, y1, -x0
    if direction == 2:   # upside down
        return -x1, -y1, -x0, -y0
    return -y1, x0, -y0, x1  # advancing up the page


def _from_local(direction: int, x: float, y: float) -> tuple[float, float]:
    if direction == 0:
        return x, y
    if direction == 1:
        return -y, x
    if direction == 2:
        return -x, -y
    return y, -x


def _straight_ascii_line(boxed: list[tuple], text: str) -> dict | None:
    """The common case where the general line builder makes no split.

    Equal vertical edges imply equal medians and centres. Monotonic x edges
    imply a +x direction and no backward jump. Reject any wide gap, then the
    general builder would make one segment whose width ends at the last box.
    """
    _, x, top, right, bottom, _ = boxed[0]
    h = bottom - top
    if h <= 0.5:
        h = 0.5
    max_gap = SEGMENT_GAP_EM * h
    last_left, last_right = x, right
    for _, left, y0, right, y1, _ in boxed:
        if y0 != top or y1 != bottom or left < last_left or right < last_right or left - last_right > max_gap:
            return None
        last_left, last_right = left, right
    return {"x": x, "y": top, "h": h, "dir": 0, "i": boxed[len(boxed) // 2][5],
            "segs": [{"t": " ".join(text.split()), "w": last_right - x, "gap": 0.0, "sp": False}]}


# A baseline tilted less than this (degrees) is read as horizontal: the text
# layer of a scan often follows a page that lay a little askew.
MIN_TURN = 1.0
_SPACE = (" ", None)
# Within one line the angle may vary this much from word to word: the text
# layer of a scan places each word on its own.
SAME_TURN = 2.0
_MIN_TURN_SIN2 = math.sin(math.radians(MIN_TURN)) ** 2


def _turn(handle, index: int, affine: tuple) -> float:
    """The angle of one character's baseline on the page, in degrees clockwise
    from horizontal, 0 for ordinary text. Upside-down text also counts as 0:
    mirrored fonts report it for upright letters, so positions decide there."""
    m = raw.FS_MATRIX()
    if not raw.FPDFText_GetMatrix(handle, index, m):
        return 0.0
    a, b, c, d = affine[:4]
    x, y = a * m.a + c * m.b, b * m.a + d * m.b
    if y * y <= _MIN_TURN_SIN2 * (x * x + y * y):
        return 0.0
    return round(math.degrees(math.atan2(y, x)) % 360, 1)


def _same_turn(turn: float, angle: float, line_start: bool) -> bool:
    """Whether text at `angle` goes on in a run at `turn`."""
    apart = abs((angle - turn + 180) % 360 - 180)
    return apart <= (0.2 if line_start else SAME_TURN)


def _turned_box(box: tuple, origin: tuple, cos: float, sin: float) -> tuple[float, float, float, float]:
    """The box of a tilted character along its own baseline. PDFium gives the
    upright rectangle around the tilted one, and the point on the baseline
    where the character starts."""
    x0, y0, x1, y1 = box
    ox, oy = origin
    above, below = (y0 - oy) / cos, (ox - x0) / sin
    across, down = (x1 - ox + above * sin) / cos, (y1 - oy - below * cos) / sin
    along, base = ox * cos + oy * sin, oy * cos - ox * sin
    if below > above and across > 0 and abs(across - down) < 0.1 * (below - above):
        return along, base + above, along + (across if cos > sin else down), base + below
    # A font without metrics: the rectangle is around the ink, not the cell.
    width, height, spread = x1 - x0, y1 - y0, cos * cos - sin * sin
    w = h = width / (cos + sin)
    if abs(spread) > 0.2:
        w, h = (width * cos - height * sin) / spread, (height * cos - width * sin) / spread
        if not (w > 0 and h > 0):
            w = h = width / (cos + sin)
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    along, base = cx * cos + cy * sin, cy * cos - cx * sin
    return along - w / 2, base - h / 2, along + w / 2, base + h / 2


def _turned_lines(handle, chars: list[tuple], turn: float, affine: tuple, flipped: bool = False) -> list[dict]:
    """Consecutive characters that share one slanted baseline angle → lines.

    PDFium looks for words and line ends along the horizontal, so in slanted
    text its breaks and generated spaces fall anywhere. Turn the characters
    until they are level, then let the gaps between them decide.
    """
    quarter = int(turn // 90)
    tilt = turn - 90 * quarter
    if tilt < 0.5 or tilt > 89.5:
        quarter, tilt = quarter + (tilt > 45), 0.0
    quarter %= 4
    cos, sin = math.cos(math.radians(tilt)), math.sin(math.radians(tilt))
    a, b, c, d, e, f = affine
    px, py = ctypes.c_double(), ctypes.c_double()
    placed: list[tuple] = []   # (character, level box, index, break before it, gap before it)
    last = None
    space = 0   # 1: PDFium generated a break here, 2: the document has a space
    steps = 0
    for ch in chars:
        if ch[1] is None:
            space = max(space, 1 if raw.FPDFText_IsGenerated(handle, ch[2]) == 1 else 2)
            continue
        box = _to_local(quarter, ch[1:5])
        if tilt:
            raw.FPDFText_GetCharOrigin(handle, ch[5], px, py)
            x, y = a * px.value + c * py.value + e, b * px.value + d * py.value + f
            x, y, _, _ = _to_local(quarter, (x, y, x, y))
            box = _turned_box(box, (x, y), cos, sin)
        gap = 0.0
        if last is not None:
            gap = box[0] - last[2]
            if abs(box[1] - last[1]) < 0.5 * (box[3] - box[1]):
                steps += 1 if box[0] >= last[0] else -1
        placed.append((ch[0], box, ch[5], space, gap))
        last, space = box, 0
    rtl = _is_rtl("".join(text for text, _, _, _, _ in placed))
    if steps < 0 and not flipped and not rtl:   # a font drawn backwards
        return _turned_lines(handle, chars, (turn + 180) % 360, affine, True)
    # Letters set apart leave a gap that is no word space.
    inner = [gap for _, _, _, space, gap in placed[1:] if not space]
    spread = max(0.0, statistics.median(inner)) if inner else 0.0
    rows: list[list[tuple]] = [[]]
    last = None
    for text, box, index, space, gap in placed:
        height = box[3] - box[1]
        if rtl:   # _build_line takes right-to-left text one row at a time
            if last is not None and abs(box[1] - last[1]) > LINE_DRIFT_EM * height:
                rows.append([])
            elif rows[-1] and space:
                rows[-1].append(_SPACE)
        elif rows[-1] and (space == 2 or gap > spread + (0.15 if space else 0.25) * height):
            rows[-1].append(_SPACE)
        rows[-1].append((text, *box, index))
        last = box
    lines = [line for row in rows for line in _build_line(row, 0)]
    for line in lines:
        x, y = line["x"], line["y"]
        line["x"], line["y"] = _from_local(quarter, x * cos - y * sin, x * sin + y * cos)
        line["dir"] = int((turn + 45) // 90) % 4
        if tilt:
            line["turn"] = turn
    return lines


def _build_line(chars: list[tuple], direction: int | None = None) -> list[dict]:
    """One PDFium line → one or more positioned lines of segments."""
    boxed = [c for c in chars if c[1] is not None]
    if not boxed:
        return []
    text_all = "".join(c[0] for c in chars)
    if text_all.isascii():
        straight = _straight_ascii_line(boxed, text_all)
        if straight is not None:
            return [straight]
    rtl = _is_rtl(text_all)
    # Upright letters over one another: a sum sign with its limit, or text
    # written downwards. The letters themselves are not turned.
    stacked = False
    if direction is None:
        direction = 0 if rtl else _direction(boxed)
        stacked = direction in (1, 3)

    out: list[dict] = []
    segments: list[dict] = []
    current: dict | None = None
    pending_space = False
    heights: list[float] = []
    tops: list[float] = []

    indices: list[int] = []

    def flush_line() -> None:
        nonlocal segments, current, heights, tops, pending_space, indices
        if current is not None:
            segments.append(current)
            current = None
        if segments:
            height = statistics.median(heights)
            top = statistics.median(tops)
            x0 = segments[0]["x0"]
            ox, oy = _from_local(direction, x0, top)
            out.append({
                "x": ox, "y": oy, "h": height, "dir": direction,
                # The middle character names the line's font: a line often
                # starts with a variable or a bullet in another one.
                "i": indices[len(indices) // 2],
                "segs": [{"t": s["t"], "w": s["x1"] - s["x0"], "gap": s["gap"], "sp": s["sp"]} for s in segments],
            })
            if stacked:
                out[-1]["stacked"] = True
        segments, heights, tops, pending_space = [], [], [], False
        indices = []

    if rtl:
        # PDFium reports no line end after a hyphen. One row at a time.
        rows: list[list[tuple]] = [[]]
        last = None
        for ch in chars:
            if ch[1] is not None:
                if last is not None:
                    em = max(ch[4] - ch[2], last[4] - last[2])
                    if abs((ch[2] + ch[4]) - (last[2] + last[4])) / 2 > LINE_DRIFT_EM * em:
                        rows.append([])
                last = ch
            rows[-1].append(ch)
        if len(rows) > 1:
            return [line for row in rows for line in _build_line(row, direction)]
        # Logical order with decreasing x: fit the whole line as one segment.
        x0 = min(c[1] for c in boxed)
        x1 = max(c[3] for c in boxed)
        y0 = statistics.median(c[2] for c in boxed)
        height = statistics.median(c[4] - c[2] for c in boxed)
        return [{"x": x0, "y": y0, "h": height, "dir": 0, "rtl": True, "i": boxed[len(boxed) // 2][5],
                 "segs": [{"t": text_all.strip(), "w": x1 - x0, "gap": 0.0, "sp": False}]}]

    # The hot loop of text extraction. Comparisons stand in for max() and
    # min() with the same results (`b if b > a else a` is max(a, b)).
    last_x0 = last_x1 = 0.0
    line_h = line_top = 0.0
    median = statistics.median
    for ch in chars:
        if ch[1] is None:
            pending_space = current is not None or bool(segments)
            continue
        if direction == 0:
            lx0, ly0, lx1, ly1 = ch[1], ch[2], ch[3], ch[4]
        else:
            lx0, ly0, lx1, ly1 = _to_local(direction, ch[1:5])
        h = ly1 - ly0
        if not h > 0.5:
            h = 0.5
        if current is not None or segments:
            # The line's height and top are medians over its characters; they
            # settle after a few, so refresh them at 1, 2, 4, 8… characters.
            count = len(heights)
            if count & (count - 1) == 0:
                line_h = median(heights)
                line_top = median(tops)
            centre = (ly0 + ly1) / 2
            line_centre = line_top + line_h / 2
            gap = lx0 - last_x1
            em = h if h > line_h else line_h
            # PDFium expands a ligature into characters that share one box,
            # so a character starting inside the previous box is no jump back.
            behind = lx0 < last_x0 - 0.5 * em
            if abs(centre - line_centre) > LINE_DRIFT_EM * em or behind:
                flush_line()
                last_x1 = lx1  # not the right edge of the line before
            elif gap > SEGMENT_GAP_EM * line_h:
                if current is not None:
                    segments.append(current)
                current = {"t": "", "x0": lx0, "x1": lx1, "gap": gap, "sp": pending_space}
                pending_space = False
        if current is None:
            current = {"t": "", "x0": lx0, "x1": lx1, "gap": 0.0, "sp": False}
            pending_space = False
        if pending_space:
            current["t"] += " "
            pending_space = False
        current["t"] += ch[0]
        if lx1 > current["x1"]:
            current["x1"] = lx1
        if lx0 < last_x1:
            if not last_x1 > lx1:
                last_x1 = lx1
        else:
            last_x1 = lx1
        last_x0 = lx0
        heights.append(h)
        tops.append(ly0)
        indices.append(ch[5])
    flush_line()
    return out


# Two pieces of one row are one line when the gap between them is below
# ROW_GAP_EM line heights, and separate words from WORD_GAP_EM on.
ROW_GAP_EM = 0.6
WORD_GAP_EM = 0.15


def _join_rows(lines: list[dict]) -> list[dict]:
    """PDFium ends a line where the text drops back from a footnote mark or an
    exponent. When the next line goes on at the same height, right where the
    last one ended, it is the same line."""
    out: list[dict] = []
    last = None
    for line in lines:
        if last is not None:
            h = last["h"]
            if (abs(line["y"] - last["y"]) < 0.15 * h and abs(line["h"] - h) < 0.15 * h
                    and not (last["dir"] or line["dir"] or "turn" in last or "turn" in line
                             or "rtl" in last or "rtl" in line)):
                gap = line["x"] - last["x"] - sum(seg["gap"] + seg["w"] for seg in last["segs"])
                if -0.1 * h < gap < ROW_GAP_EM * h:
                    first = line["segs"][0]
                    first["gap"], first["sp"] = max(0.0, gap), gap > WORD_GAP_EM * h
                    last["segs"].extend(line["segs"])
                    continue
        out.append(line)
        last = line
    return out


def reading_order(lines: list[dict]) -> list[dict]:
    """Conservative XY order, preserving each line and its character order.

    Only persistent empty x gutters separate columns. Overlapping lines and
    RTL pages retain stream order; rotated stamps follow the upright body.
    Tables with row-spanning segments therefore remain rows, not columns.
    """
    if any(line.get("rtl") for line in lines):
        return lines
    stream_index = {id(line): i for i, line in enumerate(lines)}
    body = [line for line in lines if not line.get("dir")]
    marginal = [line for line in lines if line.get("dir")]

    def right(line):
        return line["x"] + sum(s["w"] + s.get("gap", 0) for s in line["segs"])

    def order(group, depth=0):
        if depth >= 32 or len(group) < 2:
            return sorted(group, key=lambda line: stream_index[id(line)])
        em = statistics.median(l["h"] for l in group)
        by_y = sorted(group, key=lambda l: l["y"])
        # Separate full-width headings/captions/footnotes before searching
        # for column gutters, so a short footnote cannot attach to column 1.
        bottom = by_y[0]["y"] + by_y[0]["h"]
        for i in range(1, len(by_y)):
            if by_y[i]["y"] - bottom >= 2 * em:
                return order(by_y[:i], depth + 1) + order(by_y[i:], depth + 1)
            bottom = max(bottom, by_y[i]["y"] + by_y[i]["h"])
        by_x = sorted(group, key=lambda l: l["x"])
        edge = right(by_x[0])
        for i in range(1, len(by_x)):
            gap = by_x[i]["x"] - edge
            left, rest = by_x[:i], by_x[i:]
            if gap >= 2 * em and min(len(left), len(rest)) >= 3:
                if max(min(l["y"] for l in left), min(l["y"] for l in rest)) < min(max(l["y"] for l in left), max(l["y"] for l in rest)):
                    return order(left, depth + 1) + order(rest, depth + 1)
            edge = max(edge, right(by_x[i]))
        # At the same y, x-only sorting would scramble tables/equations.
        if any(b["y"] < a["y"] + a["h"] * .7 for a, b in itertools.pairwise(by_y)):
            return sorted(group, key=lambda line: stream_index[id(line)])
        return by_y

    return order(body) + marginal


def page_text(path: str, index: int) -> list[dict]:
    """Positioned text lines of one page (see the module docstring)."""
    key = _doc_key(path)
    page = _open(*key)[index]
    try:
        return _page_lines(page, _page_affine(key, index, page))
    finally:
        page.close()


if cython.compiled:
    @cython.cfunc
    @cython.locals(api=ScanAPI, handle=cython.p_void, start=cython.int, count=cython.int,
                   i=cython.int, code=cython.uint, n=cython.int, lines=list,
                   level=cython.double,
                   ox=cython.double, oy=cython.double, gap=cython.double,
                   first=cython.double, x=cython.double, end=cython.double,
                   left=cython.double, right=cython.double, y=cython.double, bottom=cython.double,
                   top=cython.double, base=cython.double, height=cython.double)
    @cython.returns(cython.int)
    def _scan_straight(api, handle, start, count, ox, oy, gap, level, lines):
        """Fuse the character loop and _straight_ascii_line for ordinary
        horizontal text. Any unsupported character, missing box, alignment
        change or long run restarts that whole line through the general path.
        No Python tuple or intermediate list per character on a hit.
        """
        box = cython.declare(ScanRect)
        m = cython.declare(TitleMatrix)
        text = cython.declare(cython.char[1024])
        indices = cython.declare(cython.int[1024])
        n = 0
        i = start
        first = x = end = top = base = height = 0.0
        while i < count:
            code = api.unicode_at(handle, i)
            if code == 10 or code == 13:
                break
            if code < 32 or code > 126 or i - start >= 1024:
                return start
            text[i - start] = cython.cast(cython.char, code)
            if code != 32:
                if not api.loose_box(handle, i, cython.address(box)):
                    return start
                if not (box.left < box.right and box.bottom < box.top):
                    return start
                left, right = box.left + ox, box.right + ox
                y, bottom = oy - box.top, oy - box.bottom
                if n == 0:
                    # Slanted text goes through the general path (_turn).
                    if api.matrix(handle, i, cython.address(m)) and m.b * m.b > level * (m.a * m.a + m.b * m.b):
                        return start
                    first, top, base = left, y, bottom
                    height = max(0.5, base - top)
                elif y != top or bottom != base or left < x or right < end or left - end > gap * height:
                    return start
                indices[n] = i
                n += 1
                x, end = left, right
            i += 1
        if n:
            value = text[:i - start].decode("ascii")
            lines.append({"x": first, "y": top, "h": height, "dir": 0, "i": indices[n // 2],
                          "segs": [{"t": " ".join(value.split()), "w": end - first, "gap": 0.0, "sp": False}]})
        return i + 1 if i < count else count


@cython.locals(i=cython.int, count=cython.int, code=cython.uint, low=cython.uint,
               next_line=cython.int, upright=cython.bint, gap=cython.double,
               a=cython.double, b=cython.double, c=cython.double,
               d=cython.double, e=cython.double, f=cython.double,
               left=cython.double, top=cython.double, right=cython.double, bottom=cython.double,
               x0=cython.double, x1=cython.double, y0=cython.double, y1=cython.double,
               edge_top=cython.double, edge_bottom=cython.double, level=cython.double,
               turn=cython.double, angle=cython.double)
def _page_lines(page: pdfium.PdfPage, affine: tuple) -> list[dict]:
    a, b, c, d, e, f = affine
    textpage = page.get_textpage()
    try:
        handle = textpage.raw
        get_unicode = raw.FPDFText_GetUnicode
        get_box = raw.FPDFText_GetLooseCharBox
        count = raw.FPDFText_CountChars(handle)
        if cython.compiled:
            # Bind the existing wheel's function pointers once per page.
            # PDFium and the grouping logic are the same as on the Python path.
            native_rect = cython.declare(ScanRect)
            m = cython.declare(TitleMatrix)
            api = cython.declare(ScanAPI, scan_api(
                ctypes.cast(get_unicode, ctypes.c_void_p).value,
                ctypes.cast(get_box, ctypes.c_void_p).value,
                ctypes.cast(raw.FPDFText_GetFontInfo, ctypes.c_void_p).value,
                ctypes.cast(raw.FPDFText_GetFontWeight, ctypes.c_void_p).value,
                ctypes.cast(raw.FPDFText_GetMatrix, ctypes.c_void_p).value))
            address = cython.declare(uintptr_t, ctypes.cast(handle, ctypes.c_void_p).value)
            native_handle = cython.declare(cython.p_void, cython.cast(cython.p_void, address))
        else:
            rect = raw.FS_RECTF()
        lines: list[dict] = []
        chars: list[tuple] = []
        # The angle of the text in `chars` (_turn), and the vertical edges of
        # the last box: they move whenever the angle changes, so an upright
        # line asks PDFium for one matrix, not one per character.
        turn = 0.0
        line_start = True
        edge_top = edge_bottom = math.nan
        unplaced = ""   # characters without a box that no placed one precedes
        next_line = 0
        upright = a == 1 and b == 0 and c == 0 and d == -1
        gap = SEGMENT_GAP_EM
        level = _MIN_TURN_SIN2
        for i in range(count):
            if cython.compiled and upright:
                if i < next_line:
                    continue
                if i == next_line:
                    before = len(lines)
                    next_line = _scan_straight(api, native_handle, i, count, e, f, gap, level, lines)
                    if i < next_line:
                        if chars and len(lines) > before:
                            lines[before:before] = _turned_lines(handle, chars, turn, affine)
                            chars = []
                            turn = 0.0
                        continue
            code = api.unicode_at(native_handle, i) if cython.compiled else get_unicode(handle, i)
            if code == 0x0A or code == 0x0D:
                next_line = i + 1
                line_start = True
                unplaced = ""
                edge_top = math.nan
                if turn:   # a slanted line may go on after PDFium's break
                    chars.append((" ", None, i))
                elif chars:
                    lines.extend(_build_line(chars))
                    chars = []
                continue
            if code == 0xFFFE or code == 0x02:
                code = 0x2D  # PDFium's marker for a line-end hyphen
            if 0xD800 <= code <= 0xDBFF and i + 1 < count:
                # PDFium hands out UTF-16 units: a character outside the
                # BMP (mathematical italics, script letters) is a
                # surrogate pair whose box is on the first unit.
                low = api.unicode_at(native_handle, i + 1) if cython.compiled else get_unicode(handle, i + 1)
                if 0xDC00 <= low <= 0xDFFF:
                    code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
            if code < 0x20 or code == 0xFFFF or 0xD800 <= code <= 0xDFFF:
                if code == 0x09:
                    chars.append((" ", None, i) if turn else _SPACE)
                continue
            ch = chr(code)
            if ch.isspace():
                chars.append((" ", None, i) if turn else _SPACE)
                continue
            if cython.compiled:
                if api.loose_box(native_handle, i, cython.address(native_rect)):
                    left, bottom, right, top = native_rect.left, native_rect.bottom, native_rect.right, native_rect.top
                else:
                    left = right = top = bottom = 0.0
            elif get_box(handle, i, rect):
                left, bottom, right, top = rect.left, rect.bottom, rect.right, rect.top
            else:
                left = right = top = bottom = 0.0
            if right <= left or top <= bottom:
                # No usable box: keep the character in the text flow.
                if chars and chars[-1][1] is not None:
                    last = chars[-1]
                    chars[-1] = (last[0] + ch,) + last[1:]
                else:
                    unplaced += ch
                continue
            x0 = a * left + c * bottom + e
            x1 = a * right + c * top + e
            y0 = b * left + d * bottom + f
            y1 = b * right + d * top + f
            # min() and max() of each pair, exactly as those return them.
            if x1 < x0:
                x0, x1 = x1, x0
            elif not x1 > x0:
                x1 = x0
            if y1 < y0:
                y0, y1 = y1, y0
            elif not y1 > y0:
                y1 = y0
            if y0 != edge_top or y1 != edge_bottom:
                edge_top, edge_bottom = y0, y1
                if cython.compiled:
                    angle = 0.0
                    if api.matrix(native_handle, i, cython.address(m)):
                        left, top = a * m.a + c * m.b, b * m.a + d * m.b
                        if top * top > level * (left * left + top * top):
                            angle = _turn(handle, i, affine)
                else:
                    angle = _turn(handle, i, affine)
                if angle != turn and not (chars and _same_turn(turn, angle, line_start)):
                    if chars:
                        lines.extend(_turned_lines(handle, chars, turn, affine) if turn else _build_line(chars))
                        chars = []
                    turn = angle
            chars.append((unplaced + ch, x0, y0, x1, y1, i))
            unplaced = ""
            line_start = False
        if chars:
            lines.extend(_turned_lines(handle, chars, turn, affine) if turn else _build_line(chars))
        lines = _join_rows(lines)
        # One font lookup per line.
        if cython.compiled:
            # A guard byte also terminates a malformed, full buffer.
            font = cython.declare(cython.char[257])
            font[256] = 0
            bits = cython.declare(cython.int)
        else:
            name = ctypes.create_string_buffer(256)
            flags = ctypes.c_int()
        styles: dict[tuple, str] = {}
        for line in lines:
            index = line.pop("i", -1)
            if index < 0:
                continue
            if cython.compiled:
                font[0] = 0
                bits = 0
                api.font_info(native_handle, index, font, 256, cython.address(bits))
                key = (cython.cast(bytes, font), bits, api.font_weight(native_handle, index))
            else:
                flags.value = 0
                name.value = b""
                raw.FPDFText_GetFontInfo(handle, index, name, 256, flags)
                key = (name.value, flags.value, raw.FPDFText_GetFontWeight(handle, index))
            if key not in styles:
                styles[key] = font_style(key[0].decode("utf-8", "replace"), key[1], key[2])
            if styles[key]:
                line["f"] = styles[key]
        return reading_order(lines) if GEOMETRIC_TEXT_ORDER else lines
    finally:
        textpage.close()


class PageLayer(NamedTuple):
    lines: list[dict]
    links: list[dict]
    failed: bool


def pages_layer(path: str, start: int, stop: int) -> list[PageLayer]:
    """Text lines and links of pages [start, stop), each page loaded once. A
    page whose text or links cannot be read is logged and says so: an empty
    page and a lost one look the same to a reader who searches."""
    key = _doc_key(path)
    pdf = _open(*key)
    out = []
    for index in range(start, stop):
        lines, links, failed = [], [], False
        try:
            page = pdf[index]
            try:
                affine = _page_affine(key, index, page)
                lines = _page_lines(page, affine)
                links = _page_links(pdf, key, page, affine)
            finally:
                page.close()
        except Exception:
            log.exception("reader: could not read the text of page %d of %s", index + 1, os.path.basename(path))
            failed = True
        out.append(PageLayer(lines, links, failed))
    return out


# ----------------------------------------------------------------------------
# Links
# ----------------------------------------------------------------------------

# External link schemes the shell may emit. Anything else (javascript:,
# file:, data:, launch and remote-goto actions) is dropped.
LINK_SCHEMES = ("http", "https", "mailto")
# PDFium gives the destination of these too: a page of another file.
_ELSEWHERE = (raw.PDFACTION_REMOTEGOTO, raw.PDFACTION_EMBEDDEDGOTO)
_URI_MAX = 8192


def safe_uri(uri: str | None) -> str | None:
    """The URI when its scheme is allowed and it has no control characters."""
    if not uri:
        return None
    uri = uri.strip()
    if not uri or len(uri) > _URI_MAX or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in uri):
        return None
    scheme, sep, rest = uri.partition(":")
    if not sep or not rest or scheme.lower() not in LINK_SCHEMES:
        return None
    return uri


def _box(affine, left: float, bottom: float, right: float, top: float) -> tuple[float, float, float, float]:
    """A page-space rectangle → its page px bounding box (x, y, w, h)."""
    a, b, c, d, e, f = affine
    xs, ys = [], []
    for px, py in ((left, bottom), (left, top), (right, bottom), (right, top)):
        xs.append(a * px + c * py + e)
        ys.append(b * px + d * py + f)
    return min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)


def _dest_target(pdf: pdfium.PdfDocument, dest, key: tuple[str, int, int]) -> dict | None:
    """A destination → {page (1-based), x, y} in the target page's px."""
    index = raw.FPDFDest_GetDestPageIndex(pdf, dest)
    if index < 0 or index >= len(pdf):
        return None
    out = {"page": index + 1, "x": None, "y": None}
    points = _dest_points(dest)
    if not points:
        return out
    # The target page's own transform, so rotation and crop box apply as they
    # do to the text.
    out["x"], out["y"] = _page_px(_page_affine(key, index), points)
    return out


def named_destination(path: str, name: str) -> dict | None:
    """Where a link to a named section of the document leads
    (`#nameddest=section.3`), as `_dest_target` gives it. None: no such name."""
    pdf = open_document(path)
    # A PDF writes its names in either encoding.
    for encoding in ("utf-8", "latin-1"):
        try:
            dest = raw.FPDF_GetNamedDestByName(pdf, name.encode(encoding))
        except UnicodeEncodeError:
            continue
        if dest:
            return _dest_target(pdf, dest, _doc_key(path))
    return None


def _uri(pdf: pdfium.PdfDocument, action) -> str | None:
    size = raw.FPDFAction_GetURIPath(pdf, action, None, 0)
    if size <= 1 or size > _URI_MAX:
        return None
    buffer = ctypes.create_string_buffer(size)
    raw.FPDFAction_GetURIPath(pdf, action, buffer, size)
    try:
        return buffer.value.decode("utf-8")
    except UnicodeDecodeError:
        return buffer.value.decode("latin-1")


def page_links(path: str, index: int) -> list[dict]:
    """Link annotations of one page: {x, y, w, h} in page px plus a target.

    The target is either "dest": {page (1-based), x, y} (page px of the
    target page, None when the destination names no position) or "uri". Links with any
    other action, a disallowed scheme or no usable rectangle are skipped.
    """
    key = _doc_key(path)
    pdf = _open(*key)
    page = pdf[index]
    try:
        return _page_links(pdf, key, page, _page_affine(key, index, page))
    finally:
        page.close()


def _page_links(pdf: pdfium.PdfDocument, key: tuple[str, int, int], page: pdfium.PdfPage,
                affine: tuple) -> list[dict]:
    out: list[dict] = []
    pos = ctypes.c_int(0)
    link = raw.FPDF_LINK()
    rect = raw.FS_RECTF()
    while raw.FPDFLink_Enumerate(page, pos, link):
        try:
            if not raw.FPDFLink_GetAnnotRect(link, rect):
                continue
            x, y, w, h = _box(affine, rect.left, rect.bottom, rect.right, rect.top)
            if not (w > 0.5 and h > 0.5) or not all(map(math.isfinite, (x, y, w, h))):
                continue
            item: dict = {"x": x, "y": y, "w": w, "h": h}
            action = raw.FPDFLink_GetAction(link)
            if action and raw.FPDFAction_GetType(action) in _ELSEWHERE:
                continue
            dest = raw.FPDFLink_GetDest(pdf, link)
            if dest:
                target = _dest_target(pdf, dest, key)
                if target is None:
                    continue
                item["dest"] = target
            else:
                if not action:
                    continue
                kind = raw.FPDFAction_GetType(action)
                if kind == raw.PDFACTION_GOTO:
                    dest = raw.FPDFAction_GetDest(pdf, action)
                    target = _dest_target(pdf, dest, key) if dest else None
                    if target is None:
                        continue
                    item["dest"] = target
                elif kind == raw.PDFACTION_URI:
                    uri = safe_uri(_uri(pdf, action))
                    if uri is None:
                        continue
                    item["uri"] = uri
                else:
                    continue
            out.append(item)
        except BAD_OBJECT:
            continue
    return out


# ----------------------------------------------------------------------------
# Images (for the scanned-page rule in ocr.py)
# ----------------------------------------------------------------------------

def _has_image(page: pdfium.PdfPage, form) -> bool:
    for _ in page.get_objects(filter=(raw.FPDF_PAGEOBJ_IMAGE,), form=form, max_depth=4):
        return True
    return False


def page_image_coverage(path: str, index: int) -> float:
    """Share of the page area covered by images, 0–1.

    Top-level image objects count by their bounds; a form XObject that
    contains an image counts by the form's bounds (a scan is often wrapped in
    one). Overlaps are summed, so the result is capped at 1."""
    pdf = open_document(path)
    page = pdf[index]
    try:
        width, height = page.get_size()
        if width <= 0 or height <= 0:
            return 0.0
        affine = _device_affine(page, width, height)
        covered = 0.0
        for obj in page.get_objects(filter=(raw.FPDF_PAGEOBJ_IMAGE, raw.FPDF_PAGEOBJ_FORM), max_depth=0):
            if obj.type == raw.FPDF_PAGEOBJ_FORM and not _has_image(page, obj):
                continue
            try:
                left, bottom, right, top = obj.get_bounds()
            except BAD_OBJECT:
                continue
            x, y, w, h = _box(affine, left, bottom, right, top)
            x0, y0 = max(0.0, x), max(0.0, y)
            x1, y1 = min(width, x + w), min(height, y + h)
            if x1 > x0 and y1 > y0:
                covered += (x1 - x0) * (y1 - y0)
        return min(1.0, covered / (width * height))
    finally:
        page.close()


# ----------------------------------------------------------------------------
# Rasters
# ----------------------------------------------------------------------------

def render_for_ocr(path: str, index: int, scale: float, rotation: int, out_path: str) -> dict:
    """Write one page as a grayscale PNG for text recognition.

    `scale` is device px per page px; `rotation` (0, 90, 180, 270) turns the
    image clockwise, for text that reads sideways on the page. Annotations are drawn, forms are not. Returns
    the page size in page px and, for rotation 0, the page's own text lines
    (ocr.py drops recognized lines that repeat them)."""
    pdf = open_document(path)
    page = pdf[index]
    try:
        page_width, page_height = page.get_size()
        bitmap = page.render(scale=scale, rotation=rotation, grayscale=True,
                             may_draw_forms=False)
        try:
            bitmap.to_pil().save(out_path, format="PNG", compress_level=1)
        finally:
            bitmap.close()
    finally:
        page.close()
    return {"w": page_width, "h": page_height,
            "lines": page_text(path, index) if rotation == 0 else None}


# ----------------------------------------------------------------------------
# Rasters
# ----------------------------------------------------------------------------

# Keep 4:4:4 JPEG available to older clients.
JPEG_QUALITY = 90
RASTER_FORMATS = ("png", "jpg")
RASTER_TILE_SIZE = 1024


def _png_bitmap(width, height, format, rev_byteorder):
    # Each full RGB scanline is followed by the next line's PNG filter
    # byte. Let PDFium write the pixels in place without repacking rows.
    stride = width * 3 + 1 if format == raw.FPDFBitmap_BGR else None
    return pdfium.PdfBitmap.new_native(width, height, format, rev_byteorder, stride=stride)


@functools.lru_cache(maxsize=1)
def _compressors():
    # Process-local. Only zlib reads the finished pixels on these threads.
    return concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="png")


def _deflate_block(data, last):
    encoder = zlib.compressobj(1, zlib.DEFLATED, -15)
    return encoder.compress(data) + encoder.flush(zlib.Z_FINISH if last else zlib.Z_SYNC_FLUSH)


def _png_strips(data, stride, height):
    """Encode three independent strips as one standard zlib stream.

    A sync flush ends a non-final block on a byte boundary. The next
    encoder starts with an empty dictionary, so no pixel copying or
    dictionary sharing is needed. Only the first strip gets a zlib
    header, and the checksum covers every scanline including filter 0.
    """
    a = stride * (height // 3)
    b = stride * (2 * height // 3)
    workers = _compressors()
    jobs = []
    try:
        jobs.append(workers.submit(_deflate_block, data[a:b], False))
        jobs.append(workers.submit(_deflate_block, data[b:], True))
        encoder = zlib.compressobj(1)
        first = encoder.compress(b"\x00") + encoder.compress(data[:a]) + encoder.flush(zlib.Z_SYNC_FLUSH)
        check = struct.pack(">I", zlib.adler32(data, zlib.adler32(b"\x00")))
        return first, jobs[0].result(), jobs[1].result(), check
    finally:
        # The PDFium bitmap owns this memory, even when an encoder fails.
        concurrent.futures.wait(jobs)


def _png(bitmap, box) -> bytes:
    """Stream RGB scanlines in bounded batches, using PNG filter 0.

    Document pages compress well without adaptive row filters. Reading
    PDFium's RGB buffer directly also avoids a second full-size bitmap.
    """
    return _png_rows(bitmap.buffer, bitmap.width, bitmap.height, bitmap.stride, box)


def _png_rows(buffer, width, height, stride, box=None) -> bytes:
    # Avoid importing Pillow's image decoders on the first bitmap in every
    # worker. PNG chunks carry the length and a CRC of the type and content.
    def putchunk(stream, kind, chunk=b""):
        stream.write(struct.pack(">I", len(chunk)))
        stream.write(kind)
        stream.write(chunk)
        stream.write(struct.pack(">I", zlib.crc32(chunk, zlib.crc32(kind))))

    left, top, right, bottom = box or (0, 0, width, height)
    out = io.BytesIO()
    out.write(b"\x89PNG\r\n\x1a\n")
    putchunk(out, b"IHDR", struct.pack(">IIBBBBB", right - left, bottom - top, 8, 2, 0, 0, 0))
    data = memoryview(buffer).cast("B")
    if box is None and stride == width * 3 + 1:
        # Padding is unspecified after rendering. Fill it explicitly. The
        # last byte is outside the PNG, and row zero needs its own prefix.
        data[stride - 1::stride] = bytes(height)
        if len(data) >= 6_000_000 and height >= 3 and (os.cpu_count() or 1) >= 8:
            for chunk in _png_strips(data[:-1].toreadonly(), stride, height):
                putchunk(out, b"IDAT", chunk)
        else:
            encoder = zlib.compressobj(1)
            putchunk(out, b"IDAT", encoder.compress(b"\x00") + encoder.compress(data[:-1]))
            putchunk(out, b"IDAT", encoder.flush())
    else:
        encoder = zlib.compressobj(1)
        for start in range(top, bottom, 64):
            rows = (data[y * stride + left * 3:y * stride + right * 3]
                    for y in range(start, min(start + 64, bottom)))
            chunk = encoder.compress(b"\x00" + b"\x00".join(rows))
            if chunk:
                putchunk(out, b"IDAT", chunk)
        putchunk(out, b"IDAT", encoder.flush())
    putchunk(out, b"IEND")
    return out.getvalue()


def render_raster(path: str, index: int, width_px: int, fmt: str = "png",
                  tile: tuple[int, int] | None = None) -> bytes:
    """Render a full page or a lossless tile, at the same PDFium scale."""
    if fmt not in RASTER_FORMATS:
        raise ValueError(fmt)
    return _render(open_document(path), index, width_px, fmt, tile)


def _render(pdf, index, width_px, fmt, tile):
    # Before the page: PDFium draws the fields of a form only on pages loaded
    # with the form environment. A page loaded first came out without them.
    try:
        pdf.init_forms()
    except pdfium.PdfiumError:
        log.warning("a form's fields are missing from its pages", exc_info=True)
    page = pdf[index]
    try:
        page_width, page_height = page.get_size()
        scale = width_px / page_width
        crop = (0, 0, 0, 0)
        tile_box = None
        if tile is not None:
            x, y = (coord * RASTER_TILE_SIZE for coord in tile)
            # PDFium helper rounds each crop up to a device pixel. Put each
            # nonzero cut halfway inside that pixel to avoid floating point
            # roundoff crossing the boundary between adjoining tiles.
            full_height = math.ceil(page_height * scale)
            end_x = min(width_px, x + RASTER_TILE_SIZE)
            end_y = min(full_height, y + RASTER_TILE_SIZE)
            # Leave a guard band for PDFium's antialiasing at the bitmap
            # edges, then crop it away before encoding the displayed tile.
            bleed = 32
            start_x = max(0, x - bleed)
            start_y = max(0, y - bleed)
            cuts = (start_x, max(0, full_height - end_y - bleed),
                    max(0, math.ceil(page_width * scale) - end_x - bleed), start_y)
            tile_box = (x - start_x, y - start_y, end_x - start_x, end_y - start_y)
            crop = tuple((cut - 0.5) / scale if cut else 0 for cut in cuts)
        elif math.ceil(page_width * scale) > width_px:
            # Rounded up to a hair over: the bitmap would be a pixel wider.
            scale = math.nextafter(scale, 0)
        # The PNG encoder reads RGB rows, Pillow's JPEG encoder reads RGBX.
        maker = _png_bitmap if fmt == "png" and tile_box is None else pdfium.PdfBitmap.new_native
        bitmap = page.render(scale=scale, crop=crop, may_draw_forms=True, bitmap_maker=maker,
                             prefer_bgrx=fmt == "jpg", rev_byteorder=True)
        try:
            if fmt == "png":
                return _png(bitmap, tile_box)
            buffer = io.BytesIO()
            bitmap.to_pil().save(buffer, format="JPEG", quality=JPEG_QUALITY, subsampling=0)
            return buffer.getvalue()
        finally:
            bitmap.close()
    finally:
        page.close()


def render_png(path: str, index: int, width_px: int) -> bytes:
    return render_raster(path, index, width_px, "png")


class LandingPage(NamedTuple):
    sizes: list[tuple[float, float]]
    outline: list[dict] | None  # None means the complete response will supply it.
    title: str
    heading: str | None
    width: int
    lines: list[dict]
    image: bytes | tuple[int, ...]
    figures_pending: bool


class _Sections(io.RawIOBase):
    """Seekable, disjoint intervals. A hole is never zero-filled.

    PDFium can recover from a failed read by dropping a font or an image.
    Reject any unexpected read. A caller that can show a separate text
    preview may explicitly defer a large, independently delimited figure.
    """

    def __init__(self, sections: list[tuple[int, bytes]], size: int, *, preview=False):
        self.sections = sorted(sections)
        self.size, self.offset = size, 0
        self.missing = None
        self.directory = True
        self.outline = False
        self.preview = preview
        self.figures_pending = False

    def _image_payload(self, start, length):
        # Never guess from an offset or file size. Only a read for the
        # entire payload of a direct, simple image XObject can be deferred.
        # Refuse indirect lengths, comments, strings and nested dictionaries.
        for base, data in self.sections:
            i = start - base
            if 0 < i <= len(data):
                if i + length <= len(data):
                    return False
                header = data[max(0, i - 2048):i]
                break
        else:
            return False
        match = re.search(rb"(?:^|\s)\d{1,10}\s+\d{1,5}\s+obj\s*<<([\w\s/.-]+)>>\s*stream\r?\n\Z", header)
        if not match:
            return False
        fields = match[1]
        if (re.findall(rb"/Type\s*/(\w+)", fields) != [b"XObject"]
                or re.findall(rb"/Subtype\s*/(\w+)", fields) != [b"Image"]
                or fields.count(b"/Length") != 1
                or not re.search(rb"/Length\s+" + str(length).encode() + rb"\s*(?:/|\Z)", fields)):
            return False
        for base, data in self.sections:
            i = start + length - base
            if 0 <= i < len(data):
                return bool(re.match(rb"\s*endstream\s+endobj\b", data[i:i + 64]))
        return False

    def tell(self):
        return self.offset

    def seek(self, offset, whence=0):
        self.offset = (0, self.offset, self.size)[whence] + offset
        return self.offset

    def readinto(self, buffer):
        if self.missing:
            return 0
        start = self.offset
        stop = start + len(buffer)
        if (self.preview and not self.directory and not self.outline and len(buffer) >= 4 * 1024 * 1024
                and self._image_payload(start, len(buffer))):
            # Signal an unavailable image to PDFium. Never synthesize any
            # bytes and never promote this bitmap to a finished page.
            self.figures_pending = True
            return 0
        for base, data in self.sections:
            if base > self.offset:
                break
            if self.offset < base + len(data):
                end = min(stop, base + len(data))
                # The ctypes array from PDFium converts a slice byte by byte.
                # A byte view copies each contiguous part of a read in bulk.
                dest = memoryview(buffer).cast("B")
                dest[self.offset - start:end - start] = memoryview(data)[self.offset - base:end - base]
                self.offset = end
                if end == stop:
                    return len(buffer)
        self.missing = {"need": self.offset, "directory": self.directory}
        if self.outline:
            self.missing["outline"] = True
        return 0


def _image_rows(page, width, height):
    affine = _device_affine(page, width, height)
    for image in page.get_objects(filter=[raw.FPDF_PAGEOBJ_IMAGE]):
        rect = image.get_bounds()
        parent = image.container
        while parent:
            rect = parent.get_matrix().on_rect(*rect)
            parent = parent.container
        _, y, _, h = _box(affine, *rect)
        yield math.floor(y), math.ceil(y + h), image


def _image_bands(page, width):
    """Find empty scanlines between rows of expensive, colour-managed images."""
    w, h = page.get_size()
    height = math.ceil(h * (width / w))
    if width * height > 6_000_000 or math.ceil(w * (width / w)) != width:
        return None
    images = list(_image_rows(page, width, height))
    if len(images) < 24 or sum(obj.get_metadata().colorspace == raw.FPDF_COLORSPACE_ICCBASED
                              for _, _, obj in images) < 12:
        return None
    # Never cut an image, even a subpixel one. Keep a common row for
    # neighbouring workers to compare. Bound the number of extra renders.
    end = 0
    cuts = []
    for start, stop, _ in sorted(images, key=lambda item: item[0]):
        if 0 < end < start < height:
            cuts.append((end + start - 1) // 2)
        end = max(end, stop)
    if not cuts:
        return None
    if len(cuts) > 2:
        cuts = [cuts[len(cuts) // 3], cuts[len(cuts) * 2 // 3]]
    return (0, *cuts, height)


def landing_band(sections, size, index, width, height, top, bottom):
    """Render a band at the original full-page transform in a private document.

    Cropping the PDFium viewport can move antialiased text by a pixel. Instead,
    skip only images wholly outside this band. Never edit a cached document.
    """
    stream = _Sections(sections, size)
    with pdfium.PdfDocument(stream) as pdf:
        pdf.init_forms()
        page = pdf[index]
        try:
            for start, stop, obj in _image_rows(page, width, height):
                if stop <= top or start > bottom:
                    if not raw.FPDFPageObj_SetIsActive(obj, False):
                        return None
            bitmap = page.render(scale=width / page.get_width(), rev_byteorder=True,
                                 bitmap_maker=_png_bitmap, may_draw_forms=True)
            try:
                stride = width * 3 + 1
                if (stream.missing or bitmap.height != height or bitmap.width != width
                        or bitmap.stride != stride):
                    return None
                data = memoryview(bitmap.buffer).cast("B")
                return bytes(data[top * stride:(bottom + 1) * stride])
            finally:
                bitmap.close()
        finally:
            page.close()


def join_bands(bands, width, height):
    """Join raw RGB rows, refusing any mismatch along a shared boundary."""
    stride = width * 3 + 1
    out = bytearray()
    for data in bands:
        if not data or (out and out[-stride:-1] != data[:stride - 1]):
            return None
        out.extend(memoryview(data)[stride if out else 0:])
    if len(out) != height * stride:
        return None
    return _png_rows(out, width, height, stride)


def finish_figure(path: str, sections, size: int, width: int) -> bytes | None:
    """Draw the cover from an extended prefix and the original verified sections."""
    import mmap

    with open(path, "rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as prefix:
        # Use a fresh document. This time *every* missing read disqualifies
        # the image, including the one the reading preview could omit.
        stream = _Sections([(0, prefix), *sections], size)
        with pdfium.PdfDocument(stream) as pdf:
            if stream.missing or not len(pdf):
                return None
            image = _render(pdf, 0, width, "png", None)
        if not stream.missing and len(image) <= 4 * 1024 * 1024:
            return image
    return None


def landing_page(sections: list[tuple[int, bytes]], size: int, index: int, width_for, parallel=False,
                 defer_sizes=False, preview=False, defer_outline=False):
    """Use a fresh document for each attempt. Never cache a partial read."""
    args = sections, size, index, width_for, parallel, defer_sizes, preview
    result = _landing_page(*args, with_outline=True)
    if not (defer_outline and isinstance(result, dict) and result.get("outline")):
        return result
    # Destination lookup can touch every page of an otherwise readable
    # paper. A failed read taints the document, so reopen it once with
    # just the page dependencies. Never reuse an incomplete outline.
    page = _landing_page(*args, with_outline=False)
    if isinstance(page, dict):
        page["outlineNeed"] = result["need"]
    return page


def _landing_page(sections, size, index, width_for, parallel, defer_sizes, preview, *, with_outline):
    stream = _Sections(sections, size, preview=preview)
    try:
        with pdfium.PdfDocument(stream) as pdf:
            if stream.missing or not 0 <= index < len(pdf) <= 1000:
                return stream.missing
            # A page tree may point into every megabyte of a large article.
            # Only the first page (auto-fit) and the requested page affect
            # this render. Other frames are empty until the full response.
            if defer_sizes:
                sizes = [pdf.get_page_size(0)] * len(pdf)
                if index:
                    sizes[index] = pdf.get_page_size(index)
            else:
                sizes = [pdf.get_page_size(i) for i in range(len(pdf))]
            if stream.missing:
                return stream.missing
            stream.directory = False
            width = width_for(sizes)
            entries = None
            if with_outline:
                stream.outline = True
                entries = _outline(pdf)
                if stream.missing:
                    return stream.missing
                stream.outline = False
            title = pdf.get_metadata_dict(skip_empty=True).get("Title", "").strip()
            # Do not load the entire cover to name a jump to a later page.
            # The normal shell refines the tab title after publication.
            heading_text = _heading(pdf) if index == 0 else None
            if stream.missing:
                return stream.missing
            page = pdf[index]
            try:
                affine = _device_affine(page, *page.get_size())
                lines = _page_lines(page, affine)
                bands = _image_bands(page, width) if parallel and not stream.missing and not stream.figures_pending else None
            finally:
                page.close()
            if stream.missing or not lines:
                return stream.missing
            upright = (1.0, 0.0, 0.0, -1.0, 0.0, sizes[index][1])
            if entries and any(abs(a - b) > 0.01 for a, b in zip(affine, upright, strict=True)):
                entries = _outline(pdf, like=(sizes[index], affine))  # cropped or rotated
            image = bands or _render(pdf, index, width, "png", None)
        if not stream.missing:
            return LandingPage(sizes, entries, title, heading_text, width, lines, image, stream.figures_pending)
    except Exception:
        if not stream.missing:
            raise
    return stream.missing


# Only the hot text loop uses the optional compiled form of this module.
# Reject a binary left over from an earlier checkout or editable install.
NATIVE_TEXT = False
if cython.compiled:
    SOURCE_SHA = build_source_sha.decode("ascii")
elif os.environ.get("PDF_VIEWER_PYTHON_TEXT") != "1":
    import hashlib
    from pathlib import Path

    try:
        from _pdfv_pdfium_native import SOURCE_SHA, _page_lines as _native_page_lines
        from _pdfv_pdfium_native import _sized_lines as _native_sized_lines

        definition = Path(__file__)
        bindings = definition.with_name("pdfium_text_bindings.pxd")
        stamp = hashlib.sha256(definition.read_bytes() + bindings.read_bytes()).hexdigest()
    except (ImportError, OSError):
        pass
    else:
        if SOURCE_SHA == stamp:
            _page_lines = _native_page_lines
            _sized_lines = _native_sized_lines
            NATIVE_TEXT = True
