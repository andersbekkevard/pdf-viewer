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
import itertools
import json
import logging
import math
import multiprocessing
import os
import pathlib
import sys
import tempfile
import threading
import time

import orjson

import ocr
import pdfium_doc
from markup import (ICON_SIZE, ICON_VERSION, MIN_RASTER_WIDTH, TEXT_RANGE_PAGES, TEXT_VERSION, PageBody,
                    landing_width, line_html, range_bodies, raster_width, shell_html)

log = logging.getLogger("pdfv.reader")

# Bump when the same page is drawn differently, so kept images are redrawn
# (tests/test_versions.py notices when the drawing code changes).
RASTER_VERSION = 2
MAX_TILED_DIMENSION = 1_000_000
# After this long without a task a worker's memory may be out of reach.
IDLE_SECONDS = 300
# Pages per worker task, so that one range spreads over several workers.
TEXT_TASK_PAGES = 8
# A slow landing page must not hold up the image indefinitely. Allow a
# few frames for its selectable text before falling back to range loading.
LANDING_TEXT_TIMEOUT = 0.050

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
        self._unstored_scans: dict[tuple[str, int], tuple[list, list[int]]] = {}
        # Tasks wait here, most urgent first, until a worker is free; the
        # pool itself never holds more than one task per worker, so a page
        # render never queues behind a backlog of text ranges.
        self._queue: list[tuple] = []
        self._queued = threading.Condition(threading.Lock())
        self._active = 0
        self._used = -math.inf   # never; the clock starts at boot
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
            except Exception as error:  # handed to the caller
                log.warning("reader: could not start %s", getattr(fn, "__name__", fn), exc_info=True)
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
                for a, b in itertools.pairwise(cuts)]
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
        return [TEXT_VERSION, TEXT_RANGE_PAGES, str(pdf), stat.st_mtime_ns, stat.st_size]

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
        crashed worker is redone page by page, and a page that could not be
        read is tried once more. One that fails again is marked and makes the
        range incomplete, so it is not cached and the next open retries it."""
        def alone(page: int) -> PageBody:
            try:
                return self._run(range_bodies, str(pdf), page, page + 1)[0]
            except concurrent.futures.process.BrokenProcessPool:
                log.error("reader: page %d of %s crashes its worker; no text", page + 1, pdf.name)
                return PageBody("", failed=True)

        bodies: list[PageBody] = []
        for start, stop, future in tasks:
            try:
                done = future.result()
            except concurrent.futures.process.BrokenProcessPool:
                done = [None] * (stop - start)
            bodies.extend(alone(page) if body is None or body.failed else body
                          for page, body in zip(range(start, stop), done, strict=True))
        return bodies, not any(body.failed for body in bodies)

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
                self._unstored_scans.pop((hash_, index), None)
            else:
                # The range is read again next time, but which of its pages
                # are scans is known, and their text can be recognized.
                known, scans = self._unstored_scans.get((hash_, index), (None, []))
                now = {i for i, body in enumerate(bodies) if body.scanned}
                self._unstored_scans[hash_, index] = stamp, sorted(now.union(scans if known == stamp else []))
            return first, bodies

    # ----------------------------------------------------------------- shell
    def shell_path(self, hash_: str) -> pathlib.Path:
        return self.entry_dir(hash_) / "shell.html"

    def _shell_stamp(self, pdf: pathlib.Path, title: str) -> str:
        stat = pdf.stat()
        return json.dumps([TEXT_VERSION, str(pdf), stat.st_mtime_ns, stat.st_size, title])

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
            except Exception:  # the tab asks for this range itself, and retries
                log.warning("reader: text ahead of the tab failed: range %d of %s", k, pdf.name, exc_info=True)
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
                body = first.result(timeout=LANDING_TEXT_TIMEOUT)[0]
                if not getattr(body, "failed", False):
                    bodies[page - 1] = body
            except TimeoutError:
                first.cancel()  # the tab asks for the page's range
            except Exception:
                log.warning("reader: no landing text for page %d of %s", page, pdf.name, exc_info=True)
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
            # A page that failed stays pending: the overlay asks for its range
            # again, and hears from that route when the text is really lost.
            page_bodies: list[str | None] = []
            for k in range(ranges):
                part = cached[k]
                size = min(count, (k + 1) * TEXT_RANGE_PAGES) - k * TEXT_RANGE_PAGES
                if part is None or len(part) != size:
                    part = [None] * size
                page_bodies.extend(None if getattr(body, "failed", False) else body for body in part)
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

    def shell_ready(self, hash_: str, pdf: pathlib.Path, title: str) -> bool:
        """Whether all text of this revision is kept."""
        return self._shell_current(self.shell_path(hash_), self._shell_stamp(pdf, title))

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

        def stored():
            try:
                return json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return None

        meta = stored()
        if isinstance(meta, dict) and "heading" in meta:
            return meta
        with self._key_lock("meta:" + hash_):
            meta = stored()   # another request may have written it
            if isinstance(meta, dict) and "heading" in meta:
                return meta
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
            except Exception:  # the title falls back to the entry name
                log.warning("reader: could not read the metadata of %s", pdf.name, exc_info=True)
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
            stamp = [str(pdf), stat.st_mtime_ns, stat.st_size, pdfium_doc.OCR_TEXT_VERSION]
        return ocr.OcrStore(self.entry_dir(hash_), stamp=stamp)

    def ocr_pages(self, hash_: str, pdf: pathlib.Path, title: str) -> list[int]:
        # Pending ranges have no scan decision yet.
        stamp = self._text_stamp(pdf)
        return [k * TEXT_RANGE_PAGES + i + 1 for k in range(self.range_count(pdf))
                for i in self._range_scans(hash_, k, stamp) or []]

    def _range_scans(self, hash_: str, index: int, stamp: list) -> list[int] | None:
        """Which pages of a text range are scans; None while it has not been read."""
        bodies = self._cached_range(hash_, index, stamp)
        if bodies is not None:
            return [i for i, body in enumerate(bodies) if body.scanned]
        known, scans = self._unstored_scans.get((hash_, index), (None, []))
        return scans if known == stamp else None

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
        revision = (str(pdf), stat.st_mtime_ns, stat.st_size, pdfium_doc.OCR_TEXT_VERSION, ocr.OCR_VERSION)
        with self._key_lock("ocr-source:" + hash_):
            previous = self._ocr_revision.get(hash_)
            if previous is not None and previous != revision:
                self.ocr_forget(hash_)
            self._ocr_revision[hash_] = revision
            key = f"{hash_}:{self._ocr_generation.get(hash_, 0)}"
        # The tab may know that a page is a scan before the page's range has
        # been read. A range that lost a page is not cached, but its scans are
        # known: do not read it again each time the tab asks.
        text_stamp = self._text_stamp(pdf)
        for k in sorted({0, *((page - 1) // TEXT_RANGE_PAGES for page in pages)}):
            if k < self.range_count(pdf) and self._range_scans(hash_, k, text_stamp) is None:
                self.text_range(hash_, pdf, k)
        self.finish_shell(hash_, pdf, title)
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
                                     "html": "".join(line_html(line) for line in lines)}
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
        except FileNotFoundError as error:  # deleted meanwhile
            if not done.done():
                done.set_exception(error)
            return
        except Exception as error:  # handed to the waiters
            log.warning("reader: could not draw %s of %s", path.name, hash_, exc_info=True)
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
