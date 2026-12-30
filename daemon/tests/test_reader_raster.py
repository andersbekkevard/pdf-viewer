"""Page rasters: formats, shared and cancellable renders, the cache budget."""
from __future__ import annotations

import concurrent.futures
import ctypes
import io
import math
import multiprocessing
import os
import pathlib
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image, ImageChops

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import markup
import reader
from test_reader import _pdf

TWO_PAGES = _pdf([
    b"<< /Type /Catalog /Pages 2 0 R >>",
    b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>",
])
HASH = "ab" * 8


def _filled_form() -> bytes:
    """One page whose only ink is the appearance of a filled-in text field."""
    ink = b"0 0 0 rg 0 0 200 40 re f"
    return _pdf([
        b"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Annots [4 0 R] >>",
        b"<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (x) /F 4 /P 3 0 R "
        b"/Rect [50 100 250 140] /AP << /N 5 0 R >> >>",
        b"<< /Type /XObject /Subtype /Form /BBox [0 0 200 40] /Length %d >>\nstream\n" % len(ink)
        + ink + b"\nendstream",
    ])


class LandingWidthTest(unittest.TestCase):
    def test_wide_slides_fit_half_a_screen(self):
        """The first image has the width the overlay's auto-fit shows."""
        self.assertEqual(markup.landing_width([(1920, 1080)], 0, 740, 1), 629)


class FormTest(unittest.TestCase):
    def test_the_first_render_of_a_document_draws_its_filled_fields(self):
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "form.pdf"
            path.write_bytes(_filled_form())
            for attempt in ("first", "second"):
                image = Image.open(io.BytesIO(reader.pdfium_doc.render_png(str(path), 0, 300))).convert("L")
                self.assertLess(image.getpixel((150, 180)), 40, attempt)


class PngTest(unittest.TestCase):
    def test_bulk_file_callback_preserves_the_bytes_across_a_section_boundary(self):
        data = bytes(range(256)) * 8192
        split = 750013
        target = (ctypes.c_ubyte * (len(data) - 17))()
        for gap in (0, 1):
            stream = reader.pdfium_doc._Sections(
                [(0, data[:split]), (split + gap, data[split + gap:])], len(data))
            stream.seek(17)
            if gap:
                self.assertEqual(stream.readinto(target), 0)
                self.assertEqual(stream.missing["need"], split)
            else:
                self.assertEqual(stream.readinto(target), len(target))
                self.assertEqual(bytes(target), data[17:])
                self.assertIsNone(stream.missing)

    def test_text_preview_only_defers_complete_direct_image_streams(self):
        length = 4 * 1024 * 1024
        payload = bytearray(length)
        fields = b'/Type /XObject /Subtype /Image /Width 1024 /Height 4096 /Length 4194304'
        def attempt(header=fields, size=length, preview=True, trailer=b'\nendstream\nendobj\n'):
            head = b'60 0 obj\n<< ' + header + b' >>\nstream\n'
            stream = reader.pdfium_doc._Sections([(0, head), (len(head) + length, trailer)],
                                                 length + len(head) + len(trailer), preview=preview)
            stream.directory = False
            stream.seek(len(head))
            self.assertEqual(stream.readinto(memoryview(payload)[:size]), 0)
            self.assertNotEqual(stream.figures_pending, bool(stream.missing))
            return stream.figures_pending
        self.assertTrue(attempt())
        self.assertFalse(attempt(preview=False))
        self.assertFalse(attempt(trailer=b''))
        self.assertFalse(attempt(trailer=b'\nendstream\nnot_an_endobj\n'))
        self.assertFalse(attempt(size=length-1))
        self.assertFalse(attempt(header=fields.replace(b'Image', b'Form')))
        self.assertFalse(attempt(header=fields.replace(b'Image', b'Font')))
        self.assertFalse(attempt(header=fields+b' 0 R'))
        self.assertFalse(attempt(header=fields+b' /Length 4000'))
        self.assertFalse(attempt(header=fields.replace(b'4194304', b'4194305')))
        self.assertFalse(attempt(header=b'/Metadata (' + fields + b')'))
        self.assertFalse(attempt(header=b'/Resources <<' + fields + b'>>'))

    def test_startup_font_lookup_preserves_pixels_and_never_populates_the_library(self):
        pdf = _pdf([
            b'<< /Type /Catalog /Pages 2 0 R >>',
            b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R '
            b'/Resources << /Font << /F 5 0 R >> >> >>',
            b'<< /Length 34 >>\nstream\nBT /F 12 Tf 22 45 Td (Stamp) Tj ET\nendstream',
            b'<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>',
        ])
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            path = root / 'article.pdf'
            path.write_bytes(pdf)
            results = []
            for initialize in (None, reader.pdfium_doc.warm_standard_fonts):
                with concurrent.futures.ProcessPoolExecutor(
                        max_workers=1, initializer=initialize, mp_context=multiprocessing.get_context('spawn')) as pool:
                    results.append(pool.submit(reader.pdfium_doc.render_png, str(path), 0, 600).result(timeout=15))
                    lines = pool.submit(reader.pdfium_doc.page_text, str(path), 0).result(timeout=15)
                    self.assertIn('Stamp', markup.page_body(lines, []))
            self.assertEqual(results[0], results[1])
            self.assertEqual(list(root.iterdir()), [path])

    def test_bands_reject_a_mismatched_seam_or_an_incomplete_worker(self):
        row = b'\x42\x23\x18\x00'
        join = reader.pdfium_doc.join_bands
        self.assertIsNone(join([row * 2, b'\x00' * 4 + row], 1, 3))
        self.assertIsNone(join([row * 2, None], 1, 3))
        self.assertIsNone(join([row * 2, row * 2], 1, 4))
        image = Image.open(io.BytesIO(join([row * 2, row * 2], 1, 3)))
        self.assertEqual(image.tobytes(), row[:3] * 3)

    def test_colour_managed_image_bands_are_pixel_identical_to_the_whole_page(self):
        from PIL import ImageCms

        def stream(props, data):
            return b'<< %s /Length %d >>\nstream\n' % (props, len(data)) + data + b'\nendstream'

        profile = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()
        images = b''.join(b'q 20 0 0 32 %d %d cm /I Do Q\n' % (10 + x * 26, 20 + y * 67)
                          for y in range(3) for x in range(8))
        # All three rows are inside a transformed form. Text crosses the gaps.
        pdf = _pdf([
            b'<< /Type /Catalog /Pages 2 0 R >>',
            b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R '
            b'/Resources << /XObject << /Art 5 0 R >> /Font << /F 8 0 R >> >> >>',
            stream(b'', b'q 1 0 0 1 15 80 cm /Art Do Q BT /F 11 Tf 0 1 -1 0 39 80 Tm '
                   b'(Selectable across all of these images) Tj ET'),
            stream(b'/Type /XObject /Subtype /Form /BBox [0 0 242 204] '
                   b'/Resources << /XObject << /I 6 0 R >> >>', images),
            stream(b'/Type /XObject /Subtype /Image /Width 2 /Height 2 '
                   b'/ColorSpace [/ICCBased 7 0 R] /BitsPerComponent 8', bytes(range(0, 240, 20))),
            stream(b'/N 3 /Alternate /DeviceRGB', profile),
            b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        ])
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / 'figures.pdf'
            path.write_bytes(pdf)
            pool = reader.Reader(path.parent, workers=4)
            try:
                with patch.object(reader.pdfium_doc, 'join_bands', wraps=reader.pdfium_doc.join_bands) as joined:
                    result = pool.landing_page([(0, pdf)], len(pdf), 0, 900, 2)
                    self.assertEqual(joined.call_count, 1)
                self.assertFalse(result.figures_pending)
                self.assertEqual(result.image, pool._run(reader.pdfium_doc.render_png, str(path), 0, 800))
                self.assertEqual(result.lines, pool._run(reader.pdfium_doc.page_text, str(path), 0))
            finally:
                pool.pool().shutdown()

    def test_parallel_strips_match_the_original_pixels_and_ignore_padding(self):
        width, height = 1541, 1351
        pitch = width * 3
        # An odd width, unequal strips and nonzero padding exercise both
        # block boundaries, including the final row without trailing data.
        rgb = bytes(range(251)) * ((pitch * height) // 251 + 1)
        rgb = rgb[:pitch * height]
        padded = bytearray(b"\xee".join(rgb[i:i + pitch] for i in range(0, len(rgb), pitch)) + b"\xee")
        bitmap = SimpleNamespace(width=width, height=height, stride=pitch + 1, buffer=padded)
        with patch.object(os, "cpu_count", return_value=12):
            png = reader.pdfium_doc._png(bitmap, None)
        with Image.open(io.BytesIO(png)) as check:
            check.verify()
        with Image.open(io.BytesIO(png)) as image:
            self.assertEqual(image.size, (width, height))
            self.assertEqual(image.mode, "RGB")
            self.assertEqual(image.tobytes(), rgb)


class RenderTest(unittest.TestCase):
    """Real renders in worker processes."""

    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        root = pathlib.Path(cls.temp.name)
        cls.pdf = root / "doc.pdf"
        cls.pdf.write_bytes(TWO_PAGES)
        (root / "cache" / HASH).mkdir(parents=True)
        cls.reader = reader.Reader(root / "cache", workers=2)

    @classmethod
    def tearDownClass(cls):
        if cls.reader._pool is not None:
            cls.reader._pool.shutdown()
        cls.temp.cleanup()

    def test_jpeg_and_png_are_cached_apart(self):
        jpg = self.reader.raster(HASH, self.pdf, 1, 300, "jpg")
        png = self.reader.raster(HASH, self.pdf, 1, 300, "png")
        self.assertEqual(jpg.suffix, ".jpg")
        self.assertEqual(jpg.read_bytes()[:3], b"\xff\xd8\xff")
        self.assertEqual(png.read_bytes()[:8], b"\x89PNG\r\n\x1a\n")
        self.assertEqual(jpg.parent, png.parent)
        # Cached: same path again, without a render.
        with patch.object(self.reader, "_submit", side_effect=AssertionError("rendered twice")):
            self.assertEqual(self.reader.raster(HASH, self.pdf, 1, 300, "jpg"), jpg)

    def test_tiles_match_the_full_pdfium_render(self):
        pdf = self.pdf.with_name("text.pdf")
        # Diagonal and filled shapes cross the tile boundaries in both axes.
        stream = b"0.2 0.6 0.7 rg 83 20 181 173 re f 1 0 0 RG 0.75 w 0 0 m 300 400 l S"
        pdf.write_bytes(_pdf([
            b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R >>",
            b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
        ]))
        for width in (1800, 1801):
            whole = self.reader.raster(HASH, pdf, 1, width)
            with Image.open(whole) as full:
                self.assertEqual(full.mode, "RGB")
                self.assertEqual(full.getpixel((700, 1800)), (51, 153, 179))
                for column, row in ((0, 0), (1, 0), (0, 1), (1, 1), (0, 2), (1, 2)):
                    future, key = self.reader.raster_job(HASH, pdf, 1, width, tile=(column, row))
                    try:
                        with Image.open(future.result()) as tile:
                            x, y = column * 1024, row * 1024
                            box = (x, y, min(x + 1024, full.width), min(y + 1024, full.height))
                            reference = full.crop(box)
                            self.assertEqual(tile.size, reference.size)
                            # PDFium's clipped diagonal antialiasing can differ by
                            # a couple of 8-bit levels at identical geometry.
                            differences = ImageChops.difference(tile, reference).getextrema()
                            self.assertLessEqual(max(high for _, high in differences), 2)
                    finally:
                        self.reader.raster_release(key)
        with self.assertRaises(IndexError):
            self.reader.raster_job(HASH, pdf, 1, width, tile=(2, 0))

    def test_an_image_is_as_wide_as_asked(self):
        # The overlay throws a preview away that is not.
        for width in (316, 317, 335, 336, 340):
            with self.subTest(width), Image.open(self.reader.raster(HASH, self.pdf, 1, width)) as image:
                self.assertEqual(image.size, (width, math.ceil(792 * width / 612)))

    def test_unknown_format_and_page(self):
        with self.assertRaises(ValueError):
            self.reader.raster(HASH, self.pdf, 1, 300, "gif")
        with self.assertRaises(IndexError):
            self.reader.raster(HASH, self.pdf, 3, 300, "jpg")


class JobTest(unittest.TestCase):
    """Job bookkeeping, with the worker queue replaced by futures the test settles."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = pathlib.Path(self.temp.name)
        self.pdf = root / "doc.pdf"
        self.pdf.write_bytes(TWO_PAGES)
        (root / "cache" / HASH).mkdir(parents=True)
        self.reader = reader.Reader(root / "cache", workers=1, raster_cache_bytes=10_000)
        self.reader._sizes[(str(self.pdf), 0, 0)] = [(612.0, 792.0), (600.0, 800.0)]
        self.reader.sizes = lambda pdf: [(612.0, 792.0), (600.0, 800.0)]
        self.tasks: list[tuple[concurrent.futures.Future, tuple, float | None]] = []

        def submit(fn, *args, urgent=True, priority=None):
            future: concurrent.futures.Future = concurrent.futures.Future()
            self.tasks.append((future, args, priority))
            return future
        self.reader._submit = submit

    def tearDown(self):
        self.temp.cleanup()

    def test_source_revision_uses_a_new_raster_and_job(self):
        first, old_key = self.reader.raster_job(HASH, self.pdf, 1, 300, "jpg")
        old_path, _ = self.reader.raster_path(HASH, self.pdf, 1, 300, "jpg")
        self.pdf.write_bytes(TWO_PAGES + b" revised")
        second, new_key = self.reader.raster_job(HASH, self.pdf, 1, 300, "jpg")
        new_path, _ = self.reader.raster_path(HASH, self.pdf, 1, 300, "jpg")
        self.assertNotEqual(old_key, new_key)
        self.assertNotEqual(old_path, new_path)
        self.assertIsNot(first, second)
        self.assertEqual(len(self.tasks), 2)

    def test_requests_share_one_render(self):
        a, key_a = self.reader.raster_job(HASH, self.pdf, 1, 300, "jpg")
        b, key_b = self.reader.raster_job(HASH, self.pdf, 1, 300, "jpg")
        self.assertEqual(len(self.tasks), 1)
        self.assertIs(a, b)
        self.tasks[0][0].set_result(b"\xff\xd8\xffdata")
        self.assertEqual(a.result(timeout=5).read_bytes(), b"\xff\xd8\xffdata")
        self.reader.raster_release(key_a)
        self.reader.raster_release(key_b)
        self.assertEqual(self.reader._raster_jobs, {})

    def test_small_render_is_available_to_waiters_only(self):
        future, key = self.reader.raster_job(HASH, self.pdf, 1, 301, "png")
        data = b"one publication"
        self.tasks[-1][0].set_result(data)
        path = future.result(timeout=5)
        self.assertEqual(future.stat, path.stat())
        self.assertIs(future.payload, data)
        self.reader.raster_release(key)
        cached, _ = self.reader.raster_job(HASH, self.pdf, 1, 301, "png")
        self.assertEqual(cached.result(), path)
        self.assertFalse(getattr(cached, "payload", None))

    def test_arrival_while_writing_shares_the_render(self):
        # A tab can request the prepared page just as the worker finishes.
        # Check the gap between rendering and publishing the cache file.
        first, key = self.reader.raster_job(HASH, self.pdf, 1, 300)
        other = []
        replace = pathlib.Path.replace

        def arrive(tmp, path):
            other.append(self.reader.raster_job(HASH, self.pdf, 1, 300))
            return replace(tmp, path)

        with patch.object(pathlib.Path, "replace", arrive):
            self.tasks[0][0].set_result(b"rendered")
        self.assertEqual(first.result(timeout=1).read_bytes(), b"rendered")
        self.assertEqual(len(self.tasks), 1)
        self.assertIs(other[0][0], first)
        self.reader.raster_release(key)
        self.reader.raster_release(other[0][1])
        self.assertEqual(self.reader._raster_jobs, {})

    def test_released_queued_render_is_dropped(self):
        future, key = self.reader.raster_job(HASH, self.pdf, 2, 300, "jpg")
        task = self.tasks[0][0]
        self.reader.raster_release(key)
        self.assertTrue(task.cancelled(), "a queued render nobody waits for must not run")
        self.assertTrue(future.cancelled())
        self.assertEqual(self.reader._raster_jobs, {})
        # A later request starts a fresh render.
        again, key = self.reader.raster_job(HASH, self.pdf, 2, 300, "jpg")
        self.assertEqual(len(self.tasks), 2)
        self.assertFalse(again.done())

    def test_render_kept_while_another_request_waits(self):
        _, key_a = self.reader.raster_job(HASH, self.pdf, 1, 300, "jpg")
        b, key_b = self.reader.raster_job(HASH, self.pdf, 1, 300, "jpg")
        self.reader.raster_release(key_a)
        self.assertFalse(self.tasks[0][0].cancelled())
        self.tasks[0][0].set_result(b"x")
        self.assertTrue(b.result(timeout=5).is_file())

    def test_running_render_finishes_and_is_cached(self):
        future, key = self.reader.raster_job(HASH, self.pdf, 1, 300, "jpg")
        task = self.tasks[0][0]
        task.set_running_or_notify_cancel()
        self.reader.raster_release(key)
        task.set_result(b"y")
        self.assertTrue(future.result(timeout=5).is_file())

    def test_priority_reaches_the_queue(self):
        self.reader.raster_job(HASH, self.pdf, 1, 300, "jpg")
        self.reader.raster_job(HASH, self.pdf, 2, 300, "jpg", 0.5)
        self.assertEqual([t[2] for t in self.tasks], [0, 0.5])

    def test_render_error_reaches_the_request(self):
        future, key = self.reader.raster_job(HASH, self.pdf, 1, 300, "jpg")
        self.tasks[0][0].set_exception(RuntimeError("pdfium"))
        with self.assertRaises(RuntimeError):
            future.result(timeout=5)
        self.reader.raster_release(key)

    def test_cache_stays_within_budget(self):
        # Budget 10 kB; each raster 3 kB, written with increasing mtimes.
        paths = []
        for page, width in [(1, 100), (1, 200), (1, 300), (1, 400), (1, 500), (2, 100)]:
            future, key = self.reader.raster_job(HASH, self.pdf, page, width, "jpg")
            self.tasks[-1][0].set_result(b"z" * 3000)
            path = future.result(timeout=5)
            self.reader.raster_release(key)
            os.utime(path, (len(paths) + 1_000_000, len(paths) + 1_000_000))
            paths.append(path)
            for _ in range(100):  # eviction runs on its own thread
                if not self.reader._evicting:
                    break
                threading_sleep()
        files = list((self.reader.root / HASH / "reader" / "px").glob("*/*.jpg"))
        self.assertLessEqual(sum(f.stat().st_size for f in files), 10_000)
        self.assertTrue(paths[-1].is_file(), "the newest raster survives")
        self.assertFalse(paths[0].is_file(), "the least recently used raster goes first")


class WakeTest(unittest.TestCase):
    def test_wake_stirs_idle_workers_only(self):
        submitted = []
        with tempfile.TemporaryDirectory() as root:
            idle = reader.Reader(pathlib.Path(root), workers=2)
            # A machine that was started a minute ago: the clock is at 60.
            with patch.object(idle, "_submit", lambda fn, *args, **kw: submitted.append((fn, kw["priority"]))), \
                    patch.object(reader.time, "monotonic", return_value=60.0):
                idle._active = 1
                idle.wake()
                self.assertEqual(submitted, [])
                idle._active = 0
                idle.wake()
                self.assertEqual(submitted, [(reader.pdfium_doc.wake, 3)] * 2)
                idle.wake()
                self.assertEqual(len(submitted), 2)
        with patch.object(reader.pdfium_doc, "open_document", side_effect=AssertionError("library document")):
            reader.pdfium_doc.wake()


class QueueTest(unittest.TestCase):
    """Background work never takes the last free worker."""

    def test_raster_starts_while_text_fills_the_queue(self):
        started: list[str] = []
        held: list[concurrent.futures.Future] = []

        class FakePool:
            def submit(self, fn, *args):
                started.append(args[0])
                future: concurrent.futures.Future = concurrent.futures.Future()
                held.append(future)
                return future

        r = reader.Reader(pathlib.Path(tempfile.mkdtemp()), workers=3)
        r.pool = lambda: FakePool()
        for name in ("text1", "text2", "text3", "text4"):
            r._submit(print, name, urgent=False)
        wait_for(lambda: len(started) == 2)
        self.assertEqual(started, ["text1", "text2"], "one worker stays free of background work")
        done = r._submit(print, "raster")
        wait_for(lambda: len(started) == 3)
        self.assertEqual(started[-1], "raster")
        held[-1].set_result(None)
        done.result(timeout=5)
        held[0].set_result(None)
        wait_for(lambda: len(started) == 4)
        self.assertEqual(started[-1], "text3")


def wait_for(check, timeout=5.0):
    import time
    end = time.monotonic() + timeout
    while not check():
        if time.monotonic() > end:
            raise AssertionError("timed out")
        time.sleep(0.005)


class RouteTest(unittest.IsolatedAsyncioTestCase):
    """The async raster route lets go of a render when its request goes away."""

    async def test_fresh_response_keeps_identical_file_validators_and_range_handling(self):
        import main
        from starlette.requests import Request
        from starlette.responses import FileResponse

        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "page.png"
            path.write_bytes(b"rendered page")
            future = reader.RasterFuture()
            future.payload, future.stat = path.read_bytes(), path.stat()
            future.set_result(path)
            with patch.object(main, "_reader_source", lambda _: path), \
                    patch.object(main.reader, "raster_job", return_value=(future, None)):
                async def get(headers):
                    request = Request({"type": "http", "method": "GET", "headers": headers})
                    return await main._reader_raster(request, HASH, 1, 300, "png")
                response = await get([])
                self.assertEqual(response.body, future.payload)
                control = FileResponse(path, media_type="image/png", headers={"Cache-Control": "no-cache"},
                                       stat_result=path.stat())
                self.assertEqual(dict(response.headers), dict(control.headers))
                partial = await get([(b"range", b"bytes=0-3")])
                self.assertIsInstance(partial, FileResponse)

    async def test_disconnect_does_not_cancel_a_second_view_of_the_same_page(self):
        import asyncio
        import main

        shared = concurrent.futures.Future()
        both = asyncio.Event()
        released = asyncio.Event()
        requests = []

        class FakeReader:
            def raster_job(self, *args):
                requests.append(args)
                if len(requests) == 2:
                    loop.call_soon_threadsafe(both.set)
                return shared, "same"

            def raster_release(self, key):
                released.set()

        class Request:
            def __init__(self, gone):
                self.gone = gone

            async def is_disconnected(self):
                await both.wait()
                return self.gone

        loop = asyncio.get_running_loop()
        with patch.object(main, "reader", FakeReader()), \
                patch.object(main, "_reader_source", lambda _: pathlib.Path("/unused.pdf")):
            first, second = [asyncio.create_task(main._reader_raster(Request(gone), HASH, 1, 300, "png"))
                             for gone in (True, False)]
            await asyncio.wait_for(released.wait(), timeout=2)
            self.assertEqual((await first).status_code, 499)
            self.assertFalse(shared.cancelled(), "the still-visible page needs this render")
            shared.set_result(pathlib.Path("/render.png"))
            self.assertEqual((await asyncio.wait_for(second, timeout=2)).status_code, 200)

    async def test_disconnect_releases_the_render(self):
        import main

        pending: concurrent.futures.Future = concurrent.futures.Future()
        released = []

        class FakeReader:
            def raster_job(self, *args):
                return pending, "key"

            def raster_release(self, key):
                released.append(key)

        class Gone:
            async def is_disconnected(self):
                return True

        with patch.object(main, "reader", FakeReader()), \
                patch.object(main, "_reader_source", lambda hash_: pathlib.Path("/nonexistent.pdf")):
            response = await main._reader_raster(Gone(), HASH, 1, 300, "jpg")
        self.assertEqual(response.status_code, 499)
        self.assertEqual(released, ["key"])


def threading_sleep():
    import time
    time.sleep(0.01)


if __name__ == "__main__":
    unittest.main()
