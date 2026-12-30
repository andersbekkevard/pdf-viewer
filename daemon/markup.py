"""The reader's stored markup: what a PDF's text, links and outline become.

Everything the daemon keeps of a document's text (`<hash>/reader/text/`,
`shell.html`, `structure.json`) is made here from what `pdfium_doc` reads, and
is stamped with TEXT_VERSION: a digest of the code that made it. A change to
that code rebuilds the stored text on the next open; there is no version to
bump. `reader` schedules the work and stores the result.
"""
from __future__ import annotations

import functools
import hashlib
import html
import json
import math
import pathlib
import re
import unicodedata
import zlib

import pypdfium2.version

import ocr
import pdfium_doc

REPRESENTATION = "raster-v1"
MIN_RASTER_WIDTH = 1
MAX_RASTER_WIDTH = 6000
MAX_RASTER_PIXELS = 48_000_000
# Default width for consumers of the shell that do not run the overlay.
SHELL_RASTER_SCALE = 2
# Pages per text range: the unit of `/r/<hash>/text/<k>.json` and its cache.
TEXT_RANGE_PAGES = 32
# Let Chromium skip whole stretches of a long book on a zoom. Each
# group ends before a change in page size, even in a mixed-size PDF.
FRAME_GROUP_PAGES = 8


def _text_version() -> str:
    """Read once, when the daemon starts, so it names the code that runs."""
    digest = hashlib.sha256(str(pypdfium2.version.PDFIUM_INFO).encode())
    digest.update(b"geometric" if pdfium_doc.GEOMETRIC_TEXT_ORDER else b"stream")
    bindings = pathlib.Path(pdfium_doc.__file__).with_name("pdfium_text_bindings.pxd")
    for source in (__file__, pdfium_doc.__file__, bindings, ocr.__file__):
        digest.update(pathlib.Path(source).read_bytes())
    return digest.hexdigest()[:16]


TEXT_VERSION = _text_version()

BASE_CSS = """
html,body{margin:0;padding:0;height:100%}
#sidebar{position:absolute;top:0;left:0;bottom:0;width:250px;padding:0;margin:0;overflow:auto}
#outline ul{padding:0}
#outline li{list-style-type:none}
#outline li>ul{margin-left:1em}
#outline a{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-decoration:none}
#page-container{position:absolute;top:0;left:0;bottom:0;right:0;margin:0;padding:0;border:0;overflow:auto}
.pf{position:relative;background-color:#fff;overflow:hidden;margin:13px auto;border:0;box-shadow:1px 1px 3px 1px #333}
.pc{position:absolute;top:0;left:0;width:100%;height:100%;overflow:hidden;z-index:0}
.bi{position:absolute;z-index:-2;top:0;left:0;width:100%;height:100%;border:0;margin:0;user-select:none}
.t{position:absolute;white-space:pre;line-height:1;transform-origin:0 0;color:transparent;
font-family:sans-serif;font-kerning:none;font-variant-ligatures:none;cursor:text}
.t.fs{font-family:serif}.t.fm{font-family:monospace}.t.fb{font-weight:bold}.t.fi{font-style:italic}
.t .g{font-size:0}
.turned{z-index:-1}
#page-container::selection{color:transparent;background:rgba(0,100,163,.4)}
.pc>a.l{position:absolute;display:block;margin:0;padding:0;border:0;background:transparent;cursor:pointer;
-webkit-user-drag:none;user-select:none}
#page-container.pdf2html-link-pass .pc>a.l{pointer-events:none}
@media print{#sidebar{display:none}#page-container{position:static;overflow:visible}.pf{margin:0;box-shadow:none;page-break-after:always}}
"""

# Path segments after `/r/<hash>/` that are routes, never a document's slug.
_RESERVED_SLUGS = {"ocr", "icon", "text", "p", "dest"}
SLUG_MAX_LEN = 72
# Tab icon: a figure cut from the document (pdfium_doc.figure_icon), else a
# monogram. Bump when either changes, so cached icons are rebuilt.
ICON_VERSION = 1
ICON_SIZE = 64


def slug(title: str) -> str:
    """The readable part of a reader address: the title in lower-case ASCII
    words joined by hyphens, cut at a word boundary. Empty when the title has
    no letters or digits."""
    letters = "".join(ch for ch in unicodedata.normalize("NFKD", title or "") if not unicodedata.combining(ch))
    spaced = re.sub(r"[^\w]+", " ", letters)
    ascii_ = spaced.encode("ascii", "ignore").decode("ascii")
    words = re.findall(r"[a-z0-9]+", ascii_.lower())
    out = ""
    for word in words:
        candidate = f"{out}-{word}" if out else word
        if len(candidate) > SLUG_MAX_LEN:
            break
        out = candidate
    if not out and words:
        out = words[0][:SLUG_MAX_LEN]
    return out + "-pdf" if out in _RESERVED_SLUGS else out


def reader_path(hash_: str, title: str) -> str:
    """Where a tab shows the reader: `/r/<hash>/<slug>`, or `/r/<hash>/`
    for a title without a slug. Both serve the same shell."""
    return f"/r/{hash_}/{slug(title)}"


def monogram_svg(title: str, key: str) -> str:
    """The tab icon of a document without a figure: the title's first letter
    or digit on a colour chosen by the entry hash, so neighbouring tabs
    differ even when their titles begin alike."""
    letter = next((ch for ch in unicodedata.normalize("NFKD", title or "") if ch.isalnum()), "?").upper()
    hue = zlib.crc32(key.encode("utf-8")) % 360
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
            f'<rect width="32" height="32" rx="6" fill="hsl({hue},55%,42%)"/>'
            '<text x="16" y="23" text-anchor="middle" font-family="-apple-system,Helvetica,Arial,sans-serif" '
            f'font-size="20" font-weight="700" fill="#fff">{html.escape(letter)}</text></svg>')



@functools.lru_cache(maxsize=8192)
def _num(value: float) -> str:
    text = f"{value:.2f}".rstrip("0").rstrip(".")
    return text if text and text != "-0" else "0"


def line_html(line: dict) -> str:
    style = f"left:{_num(line['x'])}px;top:{_num(line['y'])}px;font-size:{_num(line['h'])}px"
    turn = line.get("turn") or 90 * line.get("dir", 0)
    if turn:
        style += f";transform:rotate({_num(turn if turn <= 180 else turn - 360)}deg)"
    segments = line["segs"]
    # Fallback family and style (pdfium_doc.font_style): fs, fm, fb, fi.
    classes = "t" + "".join(f" f{letter}" for letter in line.get("f", ""))
    if line.get("ocr"):
        classes += " ocr"
    # Not the lines of a scan that lay a little askew, nor a sum sign with its
    # limit. In recognized text the letters turn with the line (ocr._advance).
    if 10 < turn < 350 and (line.get("ocr") or not line.get("stacked")):
        classes += " turned"
    attrs = ""
    if line.get("rtl"):
        attrs = ' dir="rtl"'
    if len(segments) == 1:
        seg = segments[0]
        return f'<div class="{classes}" style="{style}"{attrs} data-w="{_num(seg["w"])}">{html.escape(seg["t"], quote=False)}<br></div>'
    parts = []
    for i, seg in enumerate(segments):
        if i:
            # PDFium has no space between some table cells and equation
            # parts, and they would be copied as one word.
            space = " " if seg["sp"] or seg["gap"] > pdfium_doc.ROW_GAP_EM * line["h"] else ""
            parts.append(f'<span class="g" style="padding-left:{_num(max(0.0, seg["gap"]))}px">{space}</span>')
        parts.append(f'<span data-w="{_num(seg["w"])}">{html.escape(seg["t"], quote=False)}</span>')
    return f'<div class="{classes}" style="{style}"{attrs}>{"".join(parts)}<br></div>'


def outline_html(entries: list[dict]) -> str:
    if not entries:
        return ""
    out = []
    depth = -1
    for entry in entries:
        level = max(0, int(entry["level"]))
        level = min(level, depth + 1)
        if level > depth:
            out.append("<ul>" * (level - depth))
        else:
            out.append("</li>" + "</ul></li>" * (depth - level))
        depth = level
        dest = json.dumps([entry["page"], "XYZ", entry["x"], entry["y"], None])
        out.append(
            f'<li><a class="l" href="#pf{entry["page"]:x}" data-reader-dest=\'{html.escape(dest, quote=True)}\'>'
            f'{html.escape(entry["title"].strip() or "Untitled", quote=False)}</a>'
        )
    out.append("</li>" + "</ul></li>" * depth + "</ul>")
    return "".join(out)


def link_html(link: dict) -> str:
    """One link annotation as a positioned, empty anchor over the raster."""
    style = (f"left:{_num(link['x'])}px;top:{_num(link['y'])}px;"
             f"width:{_num(link['w'])}px;height:{_num(link['h'])}px")
    dest = link.get("dest")
    if dest is not None:
        page = int(dest["page"])
        detail = json.dumps([page, "XYZ", dest.get("x"), dest.get("y"), None])
        return (f'<a class="l" href="#pf{page:x}" style="{style}" aria-label="Page {page}" '
                f"data-reader-dest='{html.escape(detail, quote=True)}'></a>")
    uri = html.escape(link["uri"], quote=True)
    return (f'<a class="l" href="{uri}" style="{style}" target="_blank" '
            f'rel="noopener noreferrer" title="{uri}" aria-label="{uri}"></a>')


def raster_width(page_width: float, requested: int, page_height: float) -> int:
    """Clamp a requested device width to what one page may cost."""
    width = max(MIN_RASTER_WIDTH, min(MAX_RASTER_WIDTH, int(requested)))
    pixels = width * width * (page_height / page_width)
    if pixels > MAX_RASTER_PIXELS:
        width = int((MAX_RASTER_PIXELS * page_width / page_height) ** 0.5)
    return max(MIN_RASTER_WIDTH, width)


def landing_width(sizes, index: int, container: float, ratio: float, zoom=None) -> int:
    """Match autoFit's two-decimal CSS width and the tile underlay limit."""
    try:
        zoom = float(zoom)
        if not 0.25 <= zoom <= 10:
            raise ValueError
    except (TypeError, ValueError):
        zoom = min(4 / 3, max(0.25, 0.85 * container / round(sizes[0][0], 2)))
    w, h = sizes[index]
    width = max(1, math.ceil(round(w, 2) * (zoom * ratio)))
    if width > raster_width(w, width, h) or width * width * h / w > 16_000_000:
        width = raster_width(w, int(math.sqrt(2_000_000 * w / h)), h)
    return width


def page_body(lines: list[dict], links: list[dict]) -> str:
    """A page's markup inside `.pc` after its raster: text lines, then links."""
    return "".join(line_html(line) for line in lines) + "".join(link_html(link) for link in links)


class PageBody(str):
    """A page's markup, whether it is a scan (disk caches store that
    explicitly) and whether its text could not be read."""
    def __new__(cls, markup, scanned=False, failed=False):
        obj = super().__new__(cls, markup)
        obj.scanned = scanned
        obj.failed = failed
        return obj


def range_bodies(path: str, start: int, stop: int) -> list[str]:
    sizes = pdfium_doc.page_sizes(path, start, stop)
    out = []
    layers = pdfium_doc.pages_layer(path, start, stop)
    for index, ((w, h), (lines, links, failed)) in enumerate(zip(sizes, layers, strict=True), start):
        scanned = (not failed and ocr.may_need_ocr(lines, w, h) and
                   ocr.needs_ocr(lines, w, h, pdfium_doc.page_image_coverage(path, index)))
        out.append(PageBody(page_body(lines, links), scanned, failed))
    return out


def build_shell(hash_: str, title: str, sizes: list[tuple[float, float]],
                outline: list[dict], texts: list[list[dict]],
                links: list[list[dict]] | None = None) -> str:
    """The complete shell from extracted lines and links."""
    bodies = [page_body(texts[i] if i < len(texts) else [],
                        links[i] if links and i < len(links) else [])
              for i in range(len(sizes))]
    return shell_html(hash_, title, sizes, outline, bodies)


def _canonical_script(path: str) -> str:
    return ("(function(){try{var p=" + json.dumps(path) + ",q=location.search"
            ".replace(/([?&])_open=[^&]*(&|$)/,'$1').replace(/[?&]$/,'');"
            "if(location.pathname!==p||q!==location.search)"
            "history.replaceState(history.state,'',p+q+location.hash)}catch(e){}})()")


def shell_html(hash_: str, title: str, sizes: list[tuple[float, float]],
               outline: list[dict], bodies: list[str | None], *, group_pages: bool = True) -> str:
    """The shell markup. A page whose body is None has no text yet: its
    frame carries `data-reader-pending`, and the root names where the
    overlay fetches it."""
    pending = any(body is None for body in bodies)
    loading = ' data-reader-text="complete"'
    if pending:
        loading = (f' data-reader-text="loading" data-reader-text-src="/r/{html.escape(hash_, quote=True)}/text/"'
                   f' data-reader-text-range="{TEXT_RANGE_PAGES}"')
    parts = [
        "<!DOCTYPE html>\n"
        f'<html data-pdf2html-representation="{REPRESENTATION}" data-pdf2html-text-mode="transparent"{loading}>'
        '<head><meta charset="utf-8">'
        f"<title>{html.escape(title)}</title>"
        f'<meta id="pdf2html-hash" name="pdf2html-hash" content="{html.escape(hash_, quote=True)}">'
        # The address bar shows the title (`/r/<hash>/<slug>`); the open
        # attempt's `_open` id has done its work once the shell is served.
        f"<script>{_canonical_script(reader_path(hash_, title))}</script>"
        f"<style>{BASE_CSS}</style>"
        f'<link id="pdf2html-favicon" rel="icon" href="/r/{html.escape(hash_, quote=True)}/icon?v={ICON_VERSION}">'
        '<link rel="stylesheet" href="/_assets/fonts/fk.css">'
        '<link id="pdf2html-overlay-css" rel="stylesheet" href="/_assets/overlay.css">'
        '<script id="pdf2html-overlay-js" type="module" src="/_assets/overlay.js"></script>'
        "</head><body>"
        f'<div id="sidebar"><div id="outline">{outline_html(outline)}</div></div>'
        '<div id="page-container">'
    ]
    group_end = 0
    for index, (width, height) in enumerate(sizes):
        number = index + 1
        if group_pages and len(sizes) >= 128 and index == group_end:
            group_end = number
            limit = min(len(sizes), index + FRAME_GROUP_PAGES)
            while group_end < limit and sizes[group_end] == sizes[index]:
                group_end += 1
            parts.append(
                f'<div class="pdf2html-pages" style="--sheet-width:{_num(width)}px;'
                f'--sheet-height:{_num(height)}px;--sheet-count:{group_end - index}">'
            )
        body = bodies[index] if index < len(bodies) else None
        base = f"/r/{hash_}/p/{number}/"
        first = raster_width(width, round(width * SHELL_RASTER_SCALE), height)
        parts.append(
            f'<div id="pf{number:x}" class="pf" data-page-no="{number:x}"'
            + (' data-reader-pending=""' if body is None else "")
            + (' data-reader-ocr="pending"' if getattr(body, 'scanned', False) else "")
            + f' style="width:{_num(width)}px;height:{_num(height)}px">'
            f'<div class="pc"><img class="bi" alt="" data-pdf2html-src="{base}{first}.png" '
            f'data-reader-raster="{base}" data-reader-max-width="{raster_width(width, MAX_RASTER_WIDTH, height)}" '
            f'data-reader-page-size="{width} {height}">'
            + (body or "")
            + "</div></div>"
        )
        if number == group_end:
            parts.append("</div>")
    parts.append("</div></body></html>\n")
    return "".join(parts)
