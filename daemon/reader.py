"""The reader representation: PDFium page rasters under a transparent text layer.

A reader page is the DOM the overlay already understands (`#page-container`
of `.pf` frames, `.pc`, `img.bi`, `.t` lines, `#outline`), built straight from
the PDF:

- pixels come from PDFium at the device width the browser asks for, so text,
  figures and math are as sharp as in Chrome's own viewer;
- text is one transparent `.t` element per line, fitted by the overlay to the
  width PDFium reports, for selection, find, copy and Vimium.

Nothing is converted ahead of time. The shell and every raster are derived
artifacts under `<hash>/reader/`, rebuilt on demand and safe to delete.
PDFium runs in worker processes only (`pdfium_doc`).

Each shell includes the frames for every page. At a PDF's own address the
initial text covers just the landing page when available. The overlay loads
the rest in ranges of TEXT_RANGE_PAGES from `/r/<hash>/text/<k>.json`.
The daemon caches these under `<hash>/reader/text/` and writes the complete
shell for its own reader URL once all the ranges are present.
"""
from __future__ import annotations

import concurrent.futures
from collections.abc import Callable
import functools
import heapq
import html
import json
import math
import multiprocessing
import os
import pathlib
import re
import sys
import tempfile
import threading
import time
import unicodedata
import zlib

import orjson

import ocr
import pdfium_doc

# Bump when the shell markup changes, so cached shells are rebuilt.
SHELL_VERSION = 16
# Bump when the same page is drawn differently, so kept images are redrawn.
RASTER_VERSION = 2
REPRESENTATION = "raster-v1"
MIN_RASTER_WIDTH = 1
MAX_RASTER_WIDTH = 6000
MAX_RASTER_PIXELS = 48_000_000
MAX_TILED_DIMENSION = 1_000_000
# Default width for consumers of the shell that do not run the overlay.
SHELL_RASTER_SCALE = 2
# Pages per text range: the unit of `/r/<hash>/text/<k>.json` and its cache.
TEXT_RANGE_PAGES = 32
# After this long without a task a worker's memory may be out of reach.
IDLE_SECONDS = 300
# Pages per worker task, so that one range spreads over several workers.
TEXT_TASK_PAGES = 8
# A slow landing page must not hold up the image indefinitely. Allow a
# few frames for its selectable text before falling back to range loading.
LANDING_TEXT_TIMEOUT = 0.050
# Let Chromium skip whole stretches of a long book on a zoom. Each
# group ends before a change in page size, even in a mixed-size PDF.
FRAME_GROUP_PAGES = 8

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
    spaced = re.sub(r"[^\w]+", " ", unicodedata.normalize("NFKD", title or ""))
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


def _line_html(line: dict) -> str:
    style = f"left:{_num(line['x'])}px;top:{_num(line['y'])}px;font-size:{_num(line['h'])}px"
    turn = line.get("turn") or 90 * line.get("dir", 0)
    if turn:
        style += f";transform:rotate({_num(turn if turn <= 180 else turn - 360)}deg)"
    segments = line["segs"]
    # Fallback family and style (pdfium_doc.font_style): fs, fm, fb, fi.
    classes = "t" + "".join(f" f{letter}" for letter in line.get("f", ""))
    if line.get("ocr"):
        classes += " ocr"
    # Not the lines of a scan that lay a little askew, nor a sum sign with its limit.
    if 10 < turn < 350 and not line.get("stacked"):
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


def _outline_html(entries: list[dict]) -> str:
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


def _link_html(link: dict) -> str:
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
    return "".join(_line_html(line) for line in lines) + "".join(_link_html(link) for link in links)


class PageBody(str):
    """Worker markup with its scan decision; disk caches store it explicitly."""
    def __new__(cls, markup, scanned=False):
        obj = super().__new__(cls, markup)
        obj.scanned = scanned
        return obj


def range_bodies(path: str, start: int, stop: int) -> list[str]:
    sizes = pdfium_doc.page_sizes(path, start, stop)
    out = []
    layers = pdfium_doc.pages_layer(path, start, stop)
    for index, ((w, h), (lines, links)) in enumerate(zip(sizes, layers, strict=True), start):
        scanned = (ocr.may_need_ocr(lines, w, h) and
                   ocr.needs_ocr(lines, w, h, pdfium_doc.page_image_coverage(path, index)))
        out.append(PageBody(page_body(lines, links), scanned))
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
        f'<div id="sidebar"><div id="outline">{_outline_html(outline)}</div></div>'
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


def ocr_workers() -> int:
    """Pages recognized at once. Vision spreads one page over several cores
    and the Neural Engine, so two keep it busy without starving rendering."""
    try:
        return max(1, int(os.environ.get("PDF_VIEWER_OCR_WORKERS", "2")))
    except ValueError:
        return 2


def _start_worker() -> None:
    """Set up a worker process. Its queue stays open when the daemon is
    killed, so it would wait for work for ever: end with the daemon."""
    parent = multiprocessing.parent_process()
    threading.Thread(target=lambda: (parent.join(), os._exit(0)), daemon=True).start()
    if sys.platform == "darwin":
        pdfium_doc.warm_standard_fonts()


def _worker_ready() -> bool:
    """Import the worker's native scanner before any document is opened."""
    return pdfium_doc.NATIVE_TEXT


class RasterFuture(concurrent.futures.Future):
    """After publication the first response may reuse the worker's PNG."""

    payload: bytes | None = None
    stat: os.stat_result | None = None


class Reader:
    """Derived reader artifacts for cache entries, built on demand."""

    def __init__(self, cache_root: pathlib.Path, *, workers: int | None = None,
                 raster_cache_bytes: int | None = None):
        self.root = cache_root
        self.workers = workers or max(2, min(10, (os.cpu_count() or 4) - 2))
        if raster_cache_bytes is None:
            raster_cache_bytes = int(os.environ.get("PDF_VIEWER_RASTER_CACHE_MB", "1500")) * 1024 * 1024
        self.raster_cache_bytes = raster_cache_bytes
        self._pool: concurrent.futures.ProcessPoolExecutor | None = None
        self._lock = threading.Lock()
        self._building: dict[str, threading.Lock] = {}
        self._sizes: dict[tuple[str, int, int], list[tuple[float, float]]] = {}
        self._opening_ranges = threading.BoundedSemaphore(4)
        self._opening_threads = concurrent.futures.ThreadPoolExecutor(4, thread_name_prefix="reader-open")
        # Raster jobs and the cache's byte count. Reentrant: cancelling a
        # queued render runs its done callback, which takes it again.
        self._raster_lock = threading.RLock()
        self._raster_jobs: dict[str, dict] = {}
        # Bytes in the raster cache: None until counted by the first eviction.
        self._raster_bytes: int | None = None
        self._evicting = False
        self._ocr_queue = None
        self._ocr_sources = {}
        self._ocr_generation = {}
        self._ocr_revision = {}
        # Tasks wait here, most urgent first, until a worker is free; the
        # pool itself never holds more than one task per worker, so a page
        # render never queues behind a backlog of text ranges.
        self._queue: list[tuple] = []
        self._queued = threading.Condition(threading.Lock())
        self._active = 0
        self._used = 0.0
        self._background = 0
        self._sequence = 0
        self._dispatcher: threading.Thread | None = None

    # ------------------------------------------------------------- plumbing
    def pool(self) -> concurrent.futures.ProcessPoolExecutor:
        with self._lock:
            if self._pool is None:
                self._pool = concurrent.futures.ProcessPoolExecutor(
                    max_workers=self.workers, mp_context=multiprocessing.get_context("spawn"),
                    initializer=_start_worker)
            return self._pool

    def start_workers(self) -> None:
        # Python's spawn on macOS otherwise makes an interactive render
        # wait for new workers to import the native libraries mid-open.
        for _ in range(self.workers):
            self._submit(_worker_ready)

    def wake(self) -> None:
        """A PDF is on its way. After an idle spell, let the workers page
        their memory back in now, not while a page waits for them. The last
        free worker is never taken (`_ready`)."""
        with self._queued:
            idle = time.monotonic() - self._used
            if idle < IDLE_SECONDS or self._active or self._queue:
                return
            self._used = time.monotonic()
        for _ in range(self.workers):
            self._submit(pdfium_doc.wake, priority=3)

    def _discard(self, pool: concurrent.futures.ProcessPoolExecutor) -> None:
        """Forget a broken pool; the next task starts a fresh one. Only the
        pool that broke is dropped, never one another thread just made."""
        with self._lock:
            if self._pool is pool:
                self._pool = None

    def _submit(self, fn, *args, urgent: bool = True, priority: int | None = None) -> concurrent.futures.Future:
        """Queue a worker task. Urgent tasks (rasters, the shell) run before
        background ones (text ranges), then OCR image preparation (priority 2).
        Each kind runs in submission order."""
        future: concurrent.futures.Future = concurrent.futures.Future()
        with self._queued:
            self._sequence += 1
            heapq.heappush(self._queue, (priority if priority is not None else (0 if urgent else 1), self._sequence, fn, args, future))
            if self._dispatcher is None or not self._dispatcher.is_alive():
                self._dispatcher = threading.Thread(target=self._dispatch, name="reader-dispatch", daemon=True)
                self._dispatcher.start()
            self._queued.notify()
        return future

    def _ready(self) -> bool:
        """Whether the most urgent queued task may start now. Background work
        (text ranges, OCR preparation) never takes the last free worker, so a
        page raster asked for while a book's text is being extracted starts at
        once instead of waiting for a text task to finish."""
        if not self._queue or self._active >= self.workers:
            return False
        background = self._queue[0][0] >= 1
        return not background or self.workers < 2 or self._background < self.workers - 1

    def _dispatch(self) -> None:
        while True:
            with self._queued:
                while not self._ready():
                    self._queued.wait()
                priority, _, fn, args, future = heapq.heappop(self._queue)
                self._used = time.monotonic()
                background = priority >= 1
                self._active += 1
                self._background += background
            if not future.set_running_or_notify_cancel():
                self._task_done(background)
                continue
            try:
                pool = self.pool()
                try:
                    inner = pool.submit(fn, *args)
                except concurrent.futures.process.BrokenProcessPool:
                    self._discard(pool)
                    pool = self.pool()
                    inner = pool.submit(fn, *args)
            except BaseException as error:  # noqa: BLE001 - handed to the caller
                future.set_exception(error)
                self._task_done(background)
                continue
            inner.add_done_callback(functools.partial(self._finished, pool, future, background))

    def _task_done(self, background: bool = False) -> None:
        with self._queued:
            self._active -= 1
            self._background -= background
            self._queued.notify()

    def _finished(self, pool, future: concurrent.futures.Future, background: bool,
                  inner: concurrent.futures.Future) -> None:
        self._task_done(background)
        error = inner.exception()
        if error is None:
            future.set_result(inner.result())
            return
        if isinstance(error, concurrent.futures.process.BrokenProcessPool):
            # A PDF that crashes PDFium takes its worker down; start fresh.
            self._discard(pool)
        future.set_exception(error)

    def _run(self, fn, *args):
        return self._submit(fn, *args).result()

    def _key_lock(self, key: str) -> threading.Lock:
        with self._lock:
            return self._building.setdefault(key, threading.Lock())

    def entry_dir(self, hash_: str) -> pathlib.Path:
        return self.root / hash_ / "reader"

    @staticmethod
    def _sizes_key(pdf: pathlib.Path) -> tuple[str, int, int]:
        stat = pdf.stat()
        return str(pdf), stat.st_mtime_ns, stat.st_size

    def validate_local(self, snapshot: pathlib.Path) -> list[tuple[float, float]]:
        return self._run(pdfium_doc.page_sizes, str(snapshot))

    def landing_page(self, sections, size, index, container, ratio, *, defer_sizes=False,
                     preview=False, defer_outline=False):
        measure = functools.partial(landing_width, index=index, container=container, ratio=ratio)
        result = self._run(pdfium_doc.landing_page, sections, size, index, measure, self.workers >= 4,
                           defer_sizes, preview, defer_outline)
        if not isinstance(result, pdfium_doc.LandingPage) or isinstance(result.image, bytes):
            return result
        width, cuts = result.width, result.image
        jobs = [self._submit(pdfium_doc.landing_band, sections, size, index, width, cuts[-1], a, b)
                for a, b in zip(cuts, cuts[1:])]
        image = pdfium_doc.join_bands((job.result() for job in jobs), width, cuts[-1])
        return result._replace(image=image) if image else None

    def finish_figure(self, pieces, sections, total: int, width: int) -> bytes | None:
        # Map the large prefix in a worker instead of serializing it through
        # the process pool. This file never enters the library or raster cache.
        with tempfile.NamedTemporaryFile() as file:
            file.writelines(pieces)
            file.flush()
            return self._run(pdfium_doc.finish_figure, file.name, sections, total, width)

    def remember_sizes(self, pdf: pathlib.Path, sizes: list[tuple[float, float]]) -> None:
        """Reuse page sizes read during validation of the immutable snapshot."""
        self._sizes[self._sizes_key(pdf)] = sizes

    def sizes(self, pdf: pathlib.Path) -> list[tuple[float, float]]:
        key = self._sizes_key(pdf)
        cached = self._sizes.get(key)
        if cached is None:
            cached = self._run(pdfium_doc.page_sizes, str(pdf))
            self._sizes[key] = cached
        return cached

    def _structure_path(self, hash_: str) -> pathlib.Path:
        return self.entry_dir(hash_) / "structure.json"

    def _structure(self, hash_: str, pdf: pathlib.Path) -> dict | None:
        """Page sizes and outline kept from an earlier open of this revision."""
        try:
            data = orjson.loads(self._structure_path(hash_).read_bytes())
            if data["stamp"] != self._text_stamp(pdf) or not isinstance(data["outline"], list):
                return None
            data["sizes"] = [(float(width), float(height)) for width, height in data["sizes"]]
            return data
        except (OSError, ValueError, KeyError, TypeError):
            return None

    def recall(self, hash_: str, pdf: pathlib.Path) -> None:
        """Before an open: page sizes from disk, so that opening a document
        again after a daemon restart needs no PDFium worker."""
        key = self._sizes_key(pdf)
        if key not in self._sizes:
            data = self._structure(hash_, pdf)
            if data is not None:
                self._sizes[key] = data["sizes"]

    def _outline(self, hash_: str, pdf: pathlib.Path) -> concurrent.futures.Future:
        data = self._structure(hash_, pdf)
        if data is None:
            return self._submit(pdfium_doc.outline, str(pdf))
        done: concurrent.futures.Future = concurrent.futures.Future()
        done.kept = True
        done.set_result(data["outline"])
        return done

    def _keep_structure(self, hash_: str, stamp: list, sizes: list, outline: list) -> None:
        if not (self.root / hash_).is_dir():
            return  # deleted meanwhile: do not bring it back
        path = self._structure_path(hash_)
        tmp = path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_bytes(orjson.dumps({"stamp": stamp, "sizes": sizes, "outline": outline}))
            tmp.replace(path)
        except OSError:
            tmp.unlink(missing_ok=True)

    # ------------------------------------------------------------------ text
    def range_count(self, pdf: pathlib.Path) -> int:
        return -(-len(self.sizes(pdf)) // TEXT_RANGE_PAGES)

    def _range_path(self, hash_: str, index: int) -> pathlib.Path:
        return self.entry_dir(hash_) / "text" / f"{index}.json"

    def _text_stamp(self, pdf: pathlib.Path) -> list:
        stat = pdf.stat()
        return [SHELL_VERSION, pdfium_doc.TEXT_LAYER_VERSION, TEXT_RANGE_PAGES,
                str(pdf), stat.st_mtime_ns, stat.st_size]

    def _cached_range(self, hash_: str, index: int, stamp: list) -> list[str] | None:
        try:
            data = orjson.loads(self._range_path(hash_, index).read_bytes())
        except (OSError, ValueError):
            return None
        if not isinstance(data, dict) or data.get("stamp") != stamp or not isinstance(data.get("pages"), list):
            return None
        return [PageBody(body, i in data.get("ocr", [])) for i, body in enumerate(data["pages"])]

    def _extract_start(self, pdf: pathlib.Path, index: int, count: int, urgent: bool = False) -> list:
        start = index * TEXT_RANGE_PAGES
        stop = min(count, start + TEXT_RANGE_PAGES)
        return [(task, min(stop, task + TEXT_TASK_PAGES),
                 self._submit(range_bodies, str(pdf), task, min(stop, task + TEXT_TASK_PAGES), urgent=urgent))
                for task in range(start, stop, TEXT_TASK_PAGES)]

    def _extract_finish(self, pdf: pathlib.Path, tasks: list) -> tuple[list[str], bool]:
        """Collect a range's tasks: (bodies, complete). A task lost to a
        crashed worker is redone page by page; a page that crashes again
        gets no text and makes the range incomplete, so it is not cached."""
        bodies: list[str] = []
        complete = True
        for start, stop, future in tasks:
            try:
                bodies.extend(future.result())
                continue
            except concurrent.futures.process.BrokenProcessPool:
                pass
            for page in range(start, stop):
                try:
                    bodies.extend(self._run(range_bodies, str(pdf), page, page + 1))
                except concurrent.futures.process.BrokenProcessPool:
                    bodies.append("")
                    complete = False
        return bodies, complete

    def _store_range(self, hash_: str, index: int, stamp: list, bodies: list[str]) -> None:
        if not (self.root / hash_).is_dir():
            return  # deleted while extracting: do not bring it back
        path = self._range_path(hash_, index)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_bytes(orjson.dumps({"stamp": stamp, "pages": bodies,
                                      "ocr": [i for i, body in enumerate(bodies) if getattr(body, "scanned", False)]}))
        tmp.replace(path)

    def text_range(self, hash_: str, pdf: pathlib.Path, index: int) -> tuple[int, list[str]]:
        """(first page, page bodies) of text range `index`, from the cache or
        extracted once, however many requests ask for it at the same time."""
        count = len(self.sizes(pdf))
        if index < 0 or index * TEXT_RANGE_PAGES >= count:
            raise IndexError(index)
        first = index * TEXT_RANGE_PAGES + 1
        stamp = self._text_stamp(pdf)
        cached = self._cached_range(hash_, index, stamp)
        if cached is not None:
            return first, cached
        with self._key_lock(f"text:{hash_}:{index}"):
            cached = self._cached_range(hash_, index, stamp)
            if cached is not None:
                return first, cached
            bodies, complete = self._extract_finish(pdf, self._extract_start(pdf, index, count))
            if complete:
                self._store_range(hash_, index, stamp, bodies)
            return first, bodies

    # ----------------------------------------------------------------- shell
    def shell_path(self, hash_: str) -> pathlib.Path:
        return self.entry_dir(hash_) / "shell.html"

    def _shell_stamp(self, pdf: pathlib.Path, title: str) -> str:
        stat = pdf.stat()
        return json.dumps([SHELL_VERSION, pdfium_doc.TEXT_LAYER_VERSION, str(pdf), stat.st_mtime_ns, stat.st_size, title])

    def look_ahead(self, hash_: str, pdf: pathlib.Path, index: int) -> None:
        # Keep one request window of text in progress while the tab parses
        # its current four ranges. Only actual tab requests advance it.
        k = index + 4
        if k < self.range_count(pdf) and not self._range_path(hash_, k).is_file():
            self._start_range(hash_, pdf, k)

    def _start_range(self, hash_: str, pdf: pathlib.Path, k: int) -> None:
        """Overlap the first text request with shell delivery. A browser
        asking for it joins the same extraction under text_range's lock."""
        if not self._opening_ranges.acquire(blocking=False):
            return

        def load():
            try:
                self.text_range(hash_, pdf, k)
            except Exception:
                pass  # the ordinary range endpoint can retry
            finally:
                self._opening_ranges.release()

        self._opening_threads.submit(load)

    def opening_shell(self, hash_: str, pdf: pathlib.Path, page: int, title: Callable[[], str]) -> str:
        """A bounded first response for the reader at a PDF's own address.

        Parsing an entire warm book before restoring a page is slower than
        fetching its ranges progressively. Include only the landing page's
        text, starting it alongside the outline and title on a cold open.
        Never store this partial response as a complete shell.
        """
        stamp = self._text_stamp(pdf)
        sizes = self.sizes(pdf)
        page = page if isinstance(page, int) and 1 <= page <= len(sizes) else 1
        outline = self._outline(hash_, pdf)
        bodies: list[str | None] = [None] * len(sizes)
        k, offset = divmod(page - 1, TEXT_RANGE_PAGES)
        cached = self._cached_range(hash_, k, stamp)
        if cached and offset < len(cached):
            bodies[page - 1] = cached[offset]
            first = None
        else:
            first = self._submit(range_bodies, str(pdf), page - 1, page)
        # The title may itself need a PDFium worker. Leave the pool to
        # it, the outline, the requested text and the visible raster.
        name = title()
        entries = outline.result()
        if first is not None and sizes:
            try:
                bodies[page - 1] = first.result(timeout=LANDING_TEXT_TIMEOUT)[0]
            except Exception:
                # A slow or failed page still gets normal range retries.
                first.cancel()
        document = shell_html(hash_, name, sizes, entries, bodies)
        # Start the remaining ranges as the shell leaves. Starting them
        # sooner makes a single page compete with up to 128 others.
        if first is not None and len(sizes) > 1:
            ahead = min(4, max(1, (self.workers - 1) // 2))
            for index in range(k, min(k + ahead, self.range_count(pdf))):
                self._start_range(hash_, pdf, index)
        if not hasattr(outline, "kept") and stamp == self._text_stamp(pdf):
            self._opening_threads.submit(self._keep_structure, hash_, stamp, sizes, entries)
        stat = pdf.stat()
        return document.replace(f"/r/{hash_}/p/", f"/r/{hash_}/rev/{stat.st_mtime_ns}-{stat.st_size}/p/")

    def shell(self, hash_: str, pdf: pathlib.Path, title: str,
              near_pages: tuple[int, ...] = (), *, defer_text: bool = False,
              only_complete: bool = False) -> pathlib.Path | str | None:
        """The reader shell for an entry.

        The complete shell (a file) when every text range is cached. Before
        that, the markup itself: every page frame, text for the first range,
        for the ranges of `near_pages` (1-based, such as the saved position)
        and for any range already cached, and a pending marker on the rest.
        HTTP opens use defer_text so uncached extraction cannot delay paint.
        Background completion skips the whole build at the first stale range.
        """
        path = self.shell_path(hash_)
        stamp_path = path.with_suffix(".stamp")
        stamp = self._shell_stamp(pdf, title)
        with self._key_lock("shell:" + hash_):
            if self._shell_current(path, stamp):
                return path
            sizes = self.sizes(pdf)
            count = len(sizes)
            ranges = -(-count // TEXT_RANGE_PAGES)
            text_stamp = self._text_stamp(pdf)
            cached = {}
            for k in range(ranges):
                cached[k] = self._cached_range(hash_, k, text_stamp)
                if only_complete and cached[k] is None:
                    return None
            wanted = {0} | {(page - 1) // TEXT_RANGE_PAGES for page in near_pages if 1 <= page <= count}
            if defer_text:
                wanted = set()  # Fetch uncached text after the raster can paint.
            # The outline and metadata first: they are quick, and the pool
            # runs tasks in the order they were submitted.
            outline_task = self._outline(hash_, pdf)
            started = {k: self._extract_start(pdf, k, count, urgent=True)
                       for k in sorted(wanted) if k < ranges and cached[k] is None}
            outline = outline_task.result()
            degraded = False
            for k, tasks in started.items():
                bodies, complete = self._extract_finish(pdf, tasks)
                if complete:
                    self._store_range(hash_, k, text_stamp, bodies)
                degraded = degraded or not complete
                cached[k] = bodies
            page_bodies: list[str | None] = []
            for k in range(ranges):
                part = cached[k]
                size = min(count, (k + 1) * TEXT_RANGE_PAGES) - k * TEXT_RANGE_PAGES
                page_bodies.extend(part if part is not None and len(part) == size else [None] * size)
            document = shell_html(hash_, title, sizes, outline, page_bodies)
            stat = pdf.stat()
            document = document.replace(f"/r/{hash_}/p/", f"/r/{hash_}/rev/{stat.st_mtime_ns}-{stat.st_size}/p/")
            # Only complete text is written: a page that lost its text to a
            # crashed worker is retried on the next open.
            if degraded or any(body is None for body in page_bodies):
                return document
            if not self._write_shell(hash_, path, stamp_path, stamp, document):
                return document
            return path

    def _write_shell(self, hash_: str, path: pathlib.Path, stamp_path: pathlib.Path,
                     stamp: str, document: str) -> bool:
        if not (self.root / hash_).is_dir():
            return False  # deleted while building: do not bring it back
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(document, encoding="utf-8")
        tmp.replace(path)
        stamp_path.write_text(stamp, encoding="utf-8")
        return True

    def _shell_current(self, path: pathlib.Path, stamp: str) -> bool:
        try:
            return path.is_file() and path.with_suffix(".stamp").read_text(encoding="utf-8") == stamp
        except OSError:
            return False

    def finish_shell(self, hash_: str, pdf: pathlib.Path, title: str | Callable[[], str]) -> None:
        """Write the complete shell once every text range is cached, so the
        next open needs one response. Cheap until the last range lands."""
        ranges = self.range_count(pdf)
        try:
            if sum(1 for _ in (self.entry_dir(hash_) / "text").glob("*.json")) < ranges:
                return
        except OSError:
            return
        if callable(title):
            title = title()
        if self._shell_current(self.shell_path(hash_), self._shell_stamp(pdf, title)):
            return
        # shell() checks stamps under the build lock. Only a complete,
        # current set is published. Never extract a stale range in this task.
        self.shell(hash_, pdf, title, defer_text=True, only_complete=True)

    def named_destination(self, pdf: pathlib.Path, name: str) -> dict | None:
        return self._submit(pdfium_doc.named_destination, str(pdf), name).result()

    def meta(self, hash_: str, pdf: pathlib.Path) -> dict:
        """`<hash>/meta.json`, which the sidebar header, the library and the
        tab title read: the document information PDFium reports and the
        first page's printed title (`heading`, null when there is none).
        Written the first time an entry opens; an entry from before
        `heading` existed (or converted by the retired engine) keeps its
        fields and gains that one. Never raises: a PDF PDFium cannot read
        yields what is already stored."""
        path = self.root / hash_ / "meta.json"
        try:
            meta = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            meta = None
        if isinstance(meta, dict) and "heading" in meta:
            return meta
        with self._key_lock("meta:" + hash_):
            try:
                if meta is None:
                    meta = self._submit(pdfium_doc.metadata, str(pdf)).result()
                    meta["file_size"] = pdf.stat().st_size
                elif isinstance(meta, dict):
                    meta["heading"] = self._submit(pdfium_doc.heading, str(pdf)).result()
                else:
                    return {}
                if not (self.root / hash_).is_dir():
                    return meta  # deleted meanwhile: do not bring it back
                tmp = path.with_suffix(".json.tmp")
                tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                tmp.replace(path)
            except Exception:
                pass  # the title falls back to the entry name
            return meta if isinstance(meta, dict) else {}

    def icon(self, hash_: str, pdf: pathlib.Path) -> bytes | None:
        """The tab icon cut from the document's first figure (PNG), or None
        when it has none. Cached under `<hash>/reader/`; rendered at
        background priority so it never delays a page."""
        directory = self.entry_dir(hash_)
        png = directory / f"icon-v{ICON_VERSION}.png"
        none = directory / f"icon-v{ICON_VERSION}.none"
        stat = pdf.stat()
        stamp = f"{stat.st_mtime_ns}:{stat.st_size}"
        with self._key_lock("icon:" + hash_):
            for candidate in (png, none):
                try:
                    if candidate.with_suffix(candidate.suffix + ".stamp").read_text(encoding="utf-8") == stamp:
                        return candidate.read_bytes() if candidate is png else None
                except OSError:
                    pass
            data = self._submit(pdfium_doc.figure_icon, str(pdf), ICON_SIZE, urgent=False).result()
            if not (self.root / hash_).is_dir():
                return data
            directory.mkdir(parents=True, exist_ok=True)
            target, other = (png, none) if data else (none, png)
            target.write_bytes(data or b"")
            target.with_suffix(target.suffix + ".stamp").write_text(stamp, encoding="utf-8")
            for stale in (other, other.with_suffix(other.suffix + ".stamp")):
                stale.unlink(missing_ok=True)
            return data

    def ocr_store(self, hash_: str, pdf: pathlib.Path | None = None) -> ocr.OcrStore:
        stamp = None
        if pdf is not None:
            stat = pdf.stat()
            stamp = [str(pdf), stat.st_mtime_ns, stat.st_size, pdfium_doc.TEXT_LAYER_VERSION]
        return ocr.OcrStore(self.entry_dir(hash_), stamp=stamp)

    def ocr_pages(self, hash_: str, pdf: pathlib.Path, title: str) -> list[int]:
        # Pending ranges have no scan decision yet.
        stamp = self._text_stamp(pdf)
        pages = []
        for k in range(self.range_count(pdf)):
            bodies = self._cached_range(hash_, k, stamp)
            if bodies is not None:
                pages.extend(k * TEXT_RANGE_PAGES + i + 1 for i, body in enumerate(bodies)
                             if getattr(body, "scanned", False))
        return pages

    def _ocr(self) -> ocr.OcrQueue:
        with self._lock:
            if self._ocr_queue is None:
                self._ocr_queue = ocr.OcrQueue(self._ocr_page, workers=ocr_workers())
            return self._ocr_queue

    def _ocr_page(self, key: str, page: int, background: bool) -> None:
        """Recognize one 1-based page and store it (an OcrQueue job)."""
        hash_, generation = key.split(":")
        if int(generation) != self._ocr_generation.get(hash_, 0) or not (self.root / hash_).is_dir():
            return
        pdf = self._ocr_sources[key]
        store = self.ocr_store(hash_, pdf)
        if store.has(page):
            return
        tool = ocr.tool_path()
        if tool is None:
            raise RuntimeError(ocr.unavailable_reason())
        width, height = self.sizes(pdf)[page - 1]

        def render(*args):
            return self._submit(pdfium_doc.render_for_ocr, *args, priority=2).result()

        result = ocr.recognize_page(str(pdf), page - 1, width, height, tool=tool, render=render,
                                    background=background)
        if int(generation) != self._ocr_generation.get(hash_, 0) or not (self.root / hash_).is_dir():
            raise FileNotFoundError(hash_)  # deleted meanwhile: do not bring it back
        result["version"] = ocr.OCR_VERSION
        with self._key_lock("ocr-write:" + hash_):
            if int(generation) == self._ocr_generation.get(hash_, 0) and (self.root / hash_).is_dir():
                store.put(page, result)

    def ocr_status(self, hash_: str, pdf: pathlib.Path, title: str, pages: list[int],
                   wait: float) -> dict:
        """Recognized text for 1-based pages, as the OCR route answers it.

        The first call for a document queues all its marked pages in the
        background; pages asked for with `wait` > 0 go to the front and are
        waited for up to `wait` seconds. Each page answers with a state:
        "done" (with the lines' markup in "html"), "pending", "failed", "none" (not a scanned
        page) or "unavailable"."""
        stat = pdf.stat()
        revision = (str(pdf), stat.st_mtime_ns, stat.st_size, pdfium_doc.TEXT_LAYER_VERSION, ocr.OCR_VERSION)
        with self._key_lock("ocr-source:" + hash_):
            previous = self._ocr_revision.get(hash_)
            if previous is not None and previous != revision:
                self.ocr_forget(hash_)
            self._ocr_revision[hash_] = revision
            key = f"{hash_}:{self._ocr_generation.get(hash_, 0)}"
        self.shell(hash_, pdf, title)
        marked = set(self.ocr_pages(hash_, pdf, title))
        store = self.ocr_store(hash_, pdf)
        reason = ocr.unavailable_reason() if marked else None
        out: dict = {"version": ocr.OCR_VERSION, "available": reason is None, "total": len(marked)}
        if reason is not None:
            out["reason"] = reason
        wanted = [p for p in pages if p in marked]
        if reason is None and marked:
            queue = self._ocr()
            self._ocr_sources[key] = pdf
            missing = [p for p in sorted(marked) if not store.has(p)]
            queue.submit(key, missing, ocr.BACKGROUND)
            todo = [p for p in wanted if not store.has(p)]
            if todo and wait > 0:
                queue.submit(key, todo, ocr.VISIBLE)
                queue.wait(key, todo, wait)
        states: dict = {}
        for page in pages:
            if page not in marked:
                states[str(page)] = {"state": "none"}
                continue
            result = store.get(page)
            if result is not None:
                lines = result.get("lines", [])
                states[str(page)] = {"state": "done", "lines": len(lines),
                                     "html": "".join(_line_html(line) for line in lines)}
            elif reason is not None:
                states[str(page)] = {"state": "unavailable"}
            else:
                state = self._ocr().state(key, page)
                states[str(page)] = {"state": "failed" if state == "failed" else "pending"}
        out["pages"] = states
        out["done"] = sum(1 for p in marked if store.has(p)) if marked else 0
        return out

    def ocr_forget(self, hash_: str) -> None:
        with self._key_lock("ocr-write:" + hash_):
            generation = self._ocr_generation.get(hash_, 0)
            self._ocr_generation[hash_] = generation + 1
        if self._ocr_queue is not None:
            self._ocr_queue.forget(f"{hash_}:{generation}")

    # --------------------------------------------------------------- rasters
    def raster_path(self, hash_: str, pdf: pathlib.Path, page: int, width: int,
                    fmt: str = "png", tile: tuple[int, int] | None = None) -> tuple[pathlib.Path, int]:
        """Cache path and clamped width of a 1-based page's raster."""
        sizes = self.sizes(pdf)
        if page < 1 or page > len(sizes):
            raise IndexError(page)
        if fmt not in pdfium_doc.RASTER_FORMATS:
            raise ValueError(fmt)
        page_width, page_height = sizes[page - 1]
        if tile is None:
            width = raster_width(page_width, width, page_height)
        else:
            if not MIN_RASTER_WIDTH <= width <= MAX_TILED_DIMENSION:
                raise IndexError(tile)
            scale = width / page_width
            height = math.ceil(page_height * scale)
            column, row = tile
            size = pdfium_doc.RASTER_TILE_SIZE
            if not (0 < height <= MAX_TILED_DIMENSION and fmt == "png" and
                    0 <= column * size < width and
                    0 <= row * size < height):
                raise IndexError(tile)
        stat = pdf.stat()
        revision = f"{stat.st_mtime_ns}-{stat.st_size}-v{RASTER_VERSION}"
        directory = self.entry_dir(hash_) / "px" / revision / str(width)
        if tile is not None:
            return directory / f"{page}-tiles" / f"{column}-{row}.png", width
        return directory / f"{page}.{fmt}", width

    def raster_job(self, hash_: str, pdf: pathlib.Path, page: int, width: int,
                   fmt: str = "png", priority: float = 0, *,
                   tile: tuple[int, int] | None = None) -> tuple[concurrent.futures.Future, str | None]:
        """A future for the raster's cache path, and a key to `raster_release`
        it with (None when it was already cached).

        Requests for the same raster share one render. A render still queued
        when every request for it has been released is dropped, so a page
        the reader has scrolled past or a zoom level already left costs no
        worker time. `priority` orders queued work (lower first); the default 0
        runs before text ranges (1) and OCR (2)."""
        path, width = self.raster_path(hash_, pdf, page, width, fmt, tile)
        key = f"{hash_}:{path}:{fmt}:{width}:{page}"
        with self._raster_lock:
            job = self._raster_jobs.get(key)
            if job is None:
                # Check for the published file under the same lock as the
                # in-flight job. There must never be a gap between the two.
                if path.is_file():
                    try:
                        os.utime(path)
                    except OSError:
                        pass
                    done: concurrent.futures.Future = concurrent.futures.Future()
                    done.set_result(path)
                    return done, None
                job = {"done": RasterFuture(), "waiters": 0}
                self._raster_jobs[key] = job
                args = (str(pdf), page - 1, width, fmt)
                if tile is not None:
                    args += (tile,)
                job["task"] = self._submit(pdfium_doc.render_raster, *args, priority=priority)
                job["task"].add_done_callback(functools.partial(self._raster_rendered, key, job, hash_, path))
            job["waiters"] += 1
        return job["done"], key

    def raster_release(self, key: str | None) -> None:
        """One request for the raster is gone (answered or disconnected)."""
        if key is None:
            return
        with self._raster_lock:
            job = self._raster_jobs.get(key)
            if job is None:
                return
            job["waiters"] -= 1
            if job["waiters"] > 0 or job["done"].done():
                return
            # Future.cancel succeeds only while the task waits in the queue;
            # a render already running finishes and is cached.
            if job["task"].cancel():   # its callback forgets the job
                self._raster_jobs.pop(key, None)
                job["done"].cancel()

    def _raster_rendered(self, key: str, job: dict, hash_: str, path: pathlib.Path,
                         task: concurrent.futures.Future) -> None:
        done = job["done"]
        try:
            if task.cancelled():
                done.cancel()
                return
            data = task.result()
            if not (self.root / hash_).is_dir():
                # Deleted while this page rendered: do not bring it back.
                raise FileNotFoundError(hash_)
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
            tmp.write_bytes(data)
            tmp.replace(path)
            # A fresh small raster is already in memory. Let the waiting
            # requests send those bytes with the same file validators.
            if len(data) <= 1024 * 1024:
                done.stat = path.stat()
                done.payload = data
        except BaseException as error:  # noqa: BLE001 - handed to the waiters
            if not done.done():
                done.set_exception(error)
            return
        finally:
            # A preload and the visible image share this work through
            # the atomic rename, including clients arriving during I/O.
            with self._raster_lock:
                if self._raster_jobs.get(key) is job:
                    del self._raster_jobs[key]
                # The task retains its callback and the callback holds job.
                # Break that cycle to release the encoded image promptly.
                job.pop("task", None)
        self._raster_written(len(data))
        if not done.done():
            done.set_result(path)

    def _raster_written(self, size: int) -> None:
        """Keep the raster cache within its budget: the total is counted once
        and then tracked per write, and eviction runs as soon as it is over."""
        with self._raster_lock:
            if self._raster_bytes is not None:
                self._raster_bytes += size
            over = self._raster_bytes is None or self._raster_bytes > self.raster_cache_bytes
            if over and self._evicting:
                return
            self._evicting = over
        if over:
            # Off the thread that delivers worker results.
            threading.Thread(target=self._evict_once, name="reader-evict", daemon=True).start()

    def _evict_once(self) -> None:
        try:
            self.evict()
        finally:
            with self._raster_lock:
                self._evicting = False

    def raster(self, hash_: str, pdf: pathlib.Path, page: int, width: int,
               fmt: str = "png") -> pathlib.Path:
        """Cache path of a 1-based page at a device width, rendered when not cached."""
        future, key = self.raster_job(hash_, pdf, page, width, fmt)
        try:
            return future.result()
        finally:
            self.raster_release(key)

    def evict(self) -> int:
        """Drop least-recently-used rasters until the cache fits its budget."""
        files = []
        total = 0
        for path in self.root.glob("*/reader/px/**/*"):
            if path.suffix not in (".png", ".jpg"):
                continue
            try:
                stat = path.stat()
            except OSError:
                continue
            files.append((stat.st_mtime, stat.st_size, path))
            total += stat.st_size
        removed = 0
        if total <= self.raster_cache_bytes:
            with self._raster_lock:
                self._raster_bytes = total
            return removed
        files.sort()
        target = self.raster_cache_bytes * 0.8
        for _mtime, size, path in files:
            if total <= target:
                break
            try:
                path.unlink()
                total -= size
                removed += 1
            except OSError:
                pass
        with self._raster_lock:
            self._raster_bytes = total
        return removed
