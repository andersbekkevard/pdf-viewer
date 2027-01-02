from __future__ import annotations

import concurrent.futures
import itertools
import json
import os
import pathlib
import re
import sys
import tempfile
import threading
import unittest
import xml.etree.ElementTree
from unittest.mock import patch

from fastapi import BackgroundTasks

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import ocr
import pdfium_doc
import markup
import reader


def _pdf(objects: list[bytes]) -> bytes:
    """A PDF whose object N (1-based) is objects[N-1], with a correct xref."""
    out = bytearray(b"%PDF-1.7\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % number + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    for offset in offsets:
        out += b"%010d 00000 n \n" % offset
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, xref)
    return bytes(out)


def _link(rect: bytes, target: bytes) -> bytes:
    return b"<< /Type /Annot /Subtype /Link /Border [0 0 0] /Rect [" + rect + b"] " + target + b" >>"


# Page 1 (612 x 792) carries the links; page 2 (600 x 800) is the target.
LINKS_PDF = _pdf([
    b"<< /Type /Catalog /Pages 2 0 R >>",
    b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
    b"/Annots [5 0 R 6 0 R 7 0 R 8 0 R 9 0 R 10 0 R 11 0 R] >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>",
    # 5: direct destination with a point on page 2
    _link(b"100 700 150 712", b"/Dest [4 0 R /XYZ 72 650 0]"),
    # 6: GoTo action, page only
    _link(b"100 600 150 612", b"/A << /S /GoTo /D [4 0 R /Fit] >>"),
    # 7: allowed URI
    _link(b"200 500 300 514", b"/A << /S /URI /URI (https://example.com/a?b=1&c=\"2\") >>"),
    # 8-11: disallowed or unsupported
    _link(b"200 400 300 414", b"/A << /S /URI /URI (javascript:alert\\(1\\)) >>"),
    _link(b"200 300 300 314", b"/A << /S /URI /URI (file:///etc/passwd) >>"),
    _link(b"200 200 300 214", b"/A << /S /Launch /F (calc.exe) >>"),
    _link(b"200 100 300 114", b"/A << /S /URI /URI (mailto:someone@example.com) >>"),
])


class LinkExtractionTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.path = str(pathlib.Path(cls.temp.name) / "links.pdf")
        pathlib.Path(cls.path).write_bytes(LINKS_PDF)
        cls.links = pdfium_doc.page_links(cls.path, 0)

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def test_internal_destination_with_point(self):
        link = self.links[0]
        self.assertEqual((link["x"], link["y"], link["w"], link["h"]), (100, 80, 50, 12))
        self.assertEqual(link["dest"]["page"], 2)
        self.assertAlmostEqual(link["dest"]["x"], 72)
        # Measured from the top of the 800-px-tall target page, not this one.
        self.assertAlmostEqual(link["dest"]["y"], 150)

    def test_goto_action_without_point(self):
        self.assertEqual(self.links[1]["dest"], {"page": 2, "x": None, "y": None})

    def test_only_allowed_uris_survive(self):
        uris = [link["uri"] for link in self.links if "uri" in link]
        self.assertEqual(uris, ['https://example.com/a?b=1&c="2"', "mailto:someone@example.com"])
        self.assertEqual(len(self.links), 4)

    def test_a_link_into_another_pdf_does_not_jump_inside_this_one(self):
        for kind in (b"/GoToR", b"/GoToE"):
            target = b"/A << /S %s /F (other.pdf) /D [0 /XYZ 0 700 0] >>" % kind
            with self.subTest(kind), tempfile.TemporaryDirectory() as tmp:
                path = pathlib.Path(tmp) / "remote.pdf"
                path.write_bytes(_pdf([
                    b"<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R >>",
                    b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
                    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [4 0 R] >>",
                    _link(b"100 700 150 712", target), *_bookmarks((b"Part 2", target, []))]))
                self.assertEqual(pdfium_doc.page_links(str(path), 0), [])
                self.assertEqual(pdfium_doc.outline(str(path)), [])

    def test_a_web_address_with_letters_outside_ascii_keeps_them(self):
        for encoding in ("utf-8", "latin-1"):
            uri = "https://no.wikipedia.org/wiki/Tromsø"
            with self.subTest(encoding), tempfile.TemporaryDirectory() as tmp:
                path = pathlib.Path(tmp) / "uri.pdf"
                path.write_bytes(_pdf([
                    b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
                    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [4 0 R] >>",
                    _link(b"100 700 150 712", b"/A << /S /URI /URI (%s) >>" % uri.encode(encoding))]))
                self.assertEqual(pdfium_doc.page_links(str(path), 0)[0]["uri"], uri)

    def test_page_without_links(self):
        self.assertEqual(pdfium_doc.page_links(self.path, 1), [])
        self.assertEqual([page.links for page in pdfium_doc.pages_layer(self.path, 0, 3)[1:]], [[], []])

    def test_safe_uri(self):
        for uri in ("http://a.b", "HTTPS://a.b/c", "mailto:x@y.z", "  https://a.b  "):
            self.assertIsNotNone(pdfium_doc.safe_uri(uri), uri)
        for uri in ("javascript:alert(1)", "JavaScript:x", "file:///x", "data:text/html,x",
                    "https://a.b/\nx", "https:", "//a.b", "", None, "vbscript:x"):
            self.assertIsNone(pdfium_doc.safe_uri(uri), uri)


# Page 1 is cropped: its visible top is at 747.
SECTIONS_PDF = _pdf([
    b"<< /Type /Catalog /Pages 2 0 R /Dests << /old.2 [4 0 R /Fit] >> /Names << /Dests << /Names ["
    b"(section.3) << /D [3 0 R /XYZ 100 500 0] >> (\xe6rlig) [4 0 R /Fit]] >> >> >>",
    b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /CropBox [82 97 513 747] >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>",
])


class NamedSectionTest(unittest.TestCase):
    """`#nameddest=section.3` in a link."""

    def test_names_in_both_tables_and_encodings(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = str(pathlib.Path(tmp) / "sections.pdf")
            pathlib.Path(path).write_bytes(SECTIONS_PDF)
            self.assertEqual(pdfium_doc.named_destination(path, "section.3"), {"page": 1, "x": 18.0, "y": 247.0})
            self.assertEqual(pdfium_doc.named_destination(path, "old.2")["page"], 2)
            self.assertEqual(pdfium_doc.named_destination(path, "ærlig")["page"], 2)
            self.assertIsNone(pdfium_doc.named_destination(path, "section.33"))
            self.assertIsNone(pdfium_doc.named_destination(path, "名前"))


# Bookmarks and links that name a section the ways publishers do. Pages 1-3
# are cropped (the visible page starts at 82, 97), page 4 is turned a quarter.
DEST_PDF = _pdf([
    b"<< /Type /Catalog /Pages 2 0 R /Outlines 7 0 R >>",
    b"<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R 6 0 R] /Count 4 >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /CropBox [82 97 513 747] /Annots ["
    + _link(b"100 600 150 612", b"/Dest [4 0 R /FitH 500]") + b" "
    + _link(b"100 500 150 512", b"/Dest [4 0 R /FitH null]") + b"] >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /CropBox [82 97 513 747] >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /CropBox [82 97 513 747] >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Rotate 90 >>",
    b"<< /Type /Outlines /First 8 0 R /Last 15 0 R /Count 8 >>",
    *(b"<< /Title (%s) /Parent 7 0 R /Dest %s %s >>" % (
        title, dest, b"/Next %d 0 R" % (number + 1) if number < 15 else b"")
      for number, (title, dest) in enumerate((
          (b"point", b"[4 0 R /XYZ 100 500 0]"),
          (b"height", b"[5 0 R /FitH 500]"),
          (b"box", b"[5 0 R /FitR 100 200 300 500]"),
          (b"page", b"[4 0 R /Fit]"),
          (b"open point", b"[5 0 R /XYZ null null null]"),
          (b"open height", b"[5 0 R /FitH null]"),
          (b"turned", b"[6 0 R /XYZ 100 500 0]"),
          (b"turned box", b"[6 0 R /FitR 100 200 300 500]")), start=8)),
])


class DestinationTest(unittest.TestCase):
    """A bookmark or link lands on what it names, however it names it."""

    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.path = str(pathlib.Path(cls.temp.name) / "dest.pdf")
        pathlib.Path(cls.path).write_bytes(DEST_PDF)

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def test_bookmarks(self):
        found = {entry["title"]: (entry["page"], entry["x"] and round(entry["x"]), entry["y"] and round(entry["y"]))
                 for entry in pdfium_doc.outline(self.path)}
        self.assertEqual(found, {
            "point": (2, 18, 247),        # 747 - 500, below the crop's own top
            "height": (3, None, 247),
            "box": (3, 18, 247),
            "page": (2, None, None),
            "open point": (3, None, None),  # the page top, never its foot
            "open height": (3, None, None),
            "turned": (4, 500, 100),
            "turned box": (4, 200, 100),   # the box's own top-left as shown
        })

    def test_the_early_outline_of_a_web_pdf_leads_to_the_same_places(self):
        # The first page is shown before the rest has arrived, and the tab
        # keeps the outline it got then.
        text = b"BT /F 12 Tf 100 600 Td (Section one) Tj ET"
        for extra in (b"", b"/CropBox [50 50 500 700]", b"/Rotate 90"):
            page = b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] %s /Contents 12 0 R /Resources << /Font << /F 13 0 R >> >> >>" % extra
            data = _pdf([
                b"<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R >>",
                b"<< /Type /Pages /Kids [3 0 R 4 0 R 11 0 R] /Count 3 >>", page, page,
                *_bookmarks((b"1", b"/Dest [3 0 R /XYZ 60 600 0]", []), (b"2", b"/Dest [4 0 R /XYZ 100 500 0]", []),
                            (b"3", b"/Dest [11 0 R /XYZ 60 600 0]", []), (b"4", b"/Dest [4 0 R /Fit]", []),
                            (b"5", b"/Dest [4 0 R /FitH 400]", [])),
                b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 700] >>",
                b"<< /Length %d >>\nstream\n" % len(text) + text + b"\nendstream",
                b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"])
            with self.subTest(extra), tempfile.TemporaryDirectory() as tmp:
                path = pathlib.Path(tmp) / "web.pdf"
                path.write_bytes(data)
                early = pdfium_doc.landing_page([(0, data)], len(data), 0, lambda sizes: 600)
                self.assertEqual(early.outline, pdfium_doc.outline(str(path)))
                self.assertEqual(len(early.outline), 5)

    def test_links(self):
        named, open_height = pdfium_doc.page_links(self.path, 0)
        self.assertEqual((named["dest"]["page"], round(named["dest"]["y"])), (2, 247))
        self.assertEqual(open_height["dest"], {"page": 2, "x": None, "y": None})


def _bookmarks(*tree, first=5) -> list[bytes]:
    """The /Outlines object, which gets number `first`, and those of its
    bookmarks. A bookmark is (title, target, children), its target the PDF
    source that says where it leads."""
    out = [b""]

    def add(items, parent) -> bytes:
        numbers = []
        for title, target, children in items:
            number = first + len(out)
            numbers.append(number)
            out.append(b"")
            out[number - first] = b"<< /Title (%s) /Parent %d 0 R %s %s" % (title, parent, target, add(children, number))
        for number, following in itertools.pairwise(numbers):
            out[number - first] += b"/Next %d 0 R" % following
        for number in numbers:
            out[number - first] += b" >>"
        return b"/First %d 0 R /Last %d 0 R /Count %d " % (numbers[0], numbers[-1], len(numbers)) if numbers else b""

    out[0] = b"<< /Type /Outlines %s>>" % add(tree, first)
    return out


class OutlineTest(unittest.TestCase):
    """The sidebar's outline, from the PDF to its markup."""

    def nested(self, *tree) -> list:
        """Titles as the sidebar nests them: [title, [children…]]."""
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "outline.pdf"
            path.write_bytes(_pdf([
                b"<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R >>",
                b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
                *[b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>"] * 2, *_bookmarks(*tree)]))
            html = markup.outline_html(pdfium_doc.outline(str(path)))
        root = xml.etree.ElementTree.fromstring(html or "<ul/>")

        def read(ul):
            return [[li.find("a").text, *map(read, li.findall("ul"))] for li in ul.findall("li")]
        return read(root)

    def test_chapters_under_a_heading_without_a_page_are_side_by_side(self):
        here = b"/Dest [3 0 R /Fit]"
        chapters = [(b"Ch1", here, [(b"1.1", here, [])]), (b"Ch2", here, []), (b"Ch3", here, [])]
        shown = [["Ch1", [["1.1"]]], ["Ch2"], ["Ch3"]]
        self.assertEqual(self.nested((b"Part I", b"", chapters)), shown)
        self.assertEqual(self.nested((b"Preface", here, []), (b"Part I", b"", chapters), (b"Index", here, [])),
                         [["Preface"], *shown, ["Index"]])
        self.assertEqual(self.nested((b"Book", here, [(b"Part I", b"", chapters), (b"Part II", here, [])])),
                         [["Book", [*shown, ["Part II"]]]])


class LinkHtmlTest(unittest.TestCase):
    def shell(self, links):
        return markup.build_shell("abc", "T", [(612.0, 792.0)], [], [[]], [links])

    def test_internal_link(self):
        html = self.shell([{"x": 100, "y": 80.5, "w": 50, "h": 12,
                            "dest": {"page": 26, "x": 72.0, "y": 150.25}}])
        self.assertIn(
            '<a class="l" href="#pf1a" style="left:100px;top:80.5px;width:50px;height:12px" '
            'aria-label="Page 26" data-reader-dest=\'[26, &quot;XYZ&quot;, 72.0, 150.25, null]\'></a>',
            html)

    def test_internal_link_without_point(self):
        html = self.shell([{"x": 1, "y": 2, "w": 3, "h": 4, "dest": {"page": 2, "x": None, "y": None}}])
        self.assertIn("data-reader-dest='[2, &quot;XYZ&quot;, null, null, null]'", html)

    def test_external_link_is_escaped(self):
        html = self.shell([{"x": 1, "y": 2, "w": 3, "h": 4, "uri": 'https://e.x/?a=1&b="2"\'<'}])
        match = re.search(r'<a class="l" href="([^"]*)"[^>]*></a>', html)
        assert match is not None
        self.assertEqual(match.group(1), "https://e.x/?a=1&amp;b=&quot;2&quot;&#x27;&lt;")
        self.assertIn('target="_blank" rel="noopener noreferrer"', match.group(0))

    def test_links_follow_text_inside_page_content(self):
        line = {"x": 0, "y": 0, "h": 10, "segs": [{"t": "ref", "w": 20, "gap": 0, "sp": False}]}
        html = markup.build_shell("abc", "T", [(612.0, 792.0)], [], [[line]],
                                  [[{"x": 1, "y": 2, "w": 3, "h": 4, "uri": "https://e.x"}]])
        pc = html[html.index('<div class="pc">'):]
        self.assertLess(pc.index('class="t"'), pc.index('<a class="l"'))
        self.assertLess(pc.index('<a class="l"'), pc.index("</div></div>"))

    def test_extracted_links_round_trip(self):
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "links.pdf"
            path.write_bytes(LINKS_PDF)
            sizes = pdfium_doc.page_sizes(str(path))
            html = markup.build_shell("abc", "T", sizes, [], [[], []],
                                      [page.links for page in pdfium_doc.pages_layer(str(path), 0, 2)])
        self.assertEqual(html.count('<a class="l"'), 4)
        self.assertNotIn("javascript", html)
        self.assertNotIn("file:", html)


def _text_pdf(pages: int) -> bytes:
    """`pages` pages of 300 x 400, page N showing "Page N" in Helvetica."""
    kids = " ".join(f"{4 + 2 * i} 0 R" for i in range(pages)).encode()
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [" + kids + b"] /Count %d >>" % pages,
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    for i in range(pages):
        stream = b"BT /F1 12 Tf 40 300 Td (Page %d) Tj ET" % (i + 1)
        objects.append(b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] "
                       b"/Resources << /Font << /F1 3 0 R >> >> /Contents %d 0 R >>" % (5 + 2 * i))
        objects.append(b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream")
    return _pdf(objects)


# A task covering this 1-based page exits its worker process, as a PDF that
# crashes PDFium does. Read in the worker, so it is set through the environment.
def crashing_bodies(path: str, start: int, stop: int) -> list[str]:
    crash = int(os.environ.get("PDFV_TEST_CRASH_PAGE", "0")) - 1
    if start <= crash < stop:
        os._exit(70)
    return reader.range_bodies(path, start, stop)


def failing_bodies(path: str, start: int, stop: int) -> list[str]:
    lost = int(os.environ.get("PDFV_TEST_FAIL_PAGE", "0")) - 1
    scan = int(os.environ.get("PDFV_TEST_SCAN_PAGE", "0")) - 1
    return [markup.PageBody("", failed=True) if page == lost else markup.PageBody(body, page == scan)
            for page, body in enumerate(reader.range_bodies(path, start, stop), start)]


class ShellMarkupTest(unittest.TestCase):
    def test_long_reader_preserves_page_sizes_and_order_across_groups(self):
        sizes = [(612, 792)] * 17 + [(970.5, 521.75)] * 2 + [(595.28, 841.89)] * 110
        shell = markup.shell_html("abc", "T", sizes, [], [None] * len(sizes))
        groups = shell.split('<div class="pdf2html-pages" style="')[1:]
        self.assertEqual(len(groups), 18)
        self.assertEqual([g.count('class="pf"') for g in groups], [8, 8, 1, 2] + [8] * 13 + [6])
        self.assertTrue(groups[3].startswith('--sheet-width:970.5px;--sheet-height:521.75px;--sheet-count:2"'))
        self.assertTrue(groups[-1].startswith('--sheet-width:595.28px;--sheet-height:841.89px;--sheet-count:6"'))
        self.assertEqual(shell.count('data-reader-pending'), len(sizes))
        self.assertEqual(shell.count('<div '), shell.count('</div>'))
        self.assertLess(shell.index('id="pf11"'), shell.index('id="pf12"'))

    def test_pending_pages_are_marked(self):
        html = markup.shell_html("abc", "T", [(100.0, 100.0)] * 3, [], ["<b>1</b>", None, ""])
        self.assertIn('data-reader-text="loading" data-reader-text-src="/r/abc/text/" '
                      f'data-reader-text-range="{markup.TEXT_RANGE_PAGES}"', html)
        self.assertEqual(html.count("data-reader-pending"), 1)
        self.assertNotIn('class="pdf2html-pages"', html)
        self.assertIn('<div id="pf2" class="pf" data-page-no="2" data-reader-pending="" style=', html)
        self.assertIn('data-reader-raster="/r/abc/p/1/" data-reader-max-width="6000" '
                      'data-reader-page-size="100.0 100.0"><b>1</b></div></div>', html)

    def test_complete_shell_has_no_markers(self):
        line = {"x": 0, "y": 0, "h": 10, "segs": [{"t": "x", "w": 5, "gap": 0, "sp": False}]}
        html = markup.build_shell("abc", "T", [(100.0, 100.0)] * 2, [], [[line], []])
        self.assertIn('data-reader-text="complete"', html)
        self.assertNotIn("data-reader-pending", html)
        self.assertEqual(html.count('class="t"'), 1)

    def test_page_body_is_lines_then_links(self):
        line = {"x": 0, "y": 0, "h": 10, "segs": [{"t": "ref", "w": 20, "gap": 0, "sp": False}]}
        body = markup.page_body([line], [{"x": 1, "y": 2, "w": 3, "h": 4, "uri": "https://e.x"}])
        self.assertEqual(body, markup.line_html(line) + markup.link_html({"x": 1, "y": 2, "w": 3, "h": 4,
                                                                             "uri": "https://e.x"}))


class TextRangeTest(unittest.TestCase):
    """The split shell, /r/<hash>/text/<k>.json ranges and their cache."""

    PAGES = 40  # two ranges: 1-32 and 33-40

    @classmethod
    def setUpClass(cls):
        cls.reader_pool = reader.Reader(pathlib.Path(tempfile.mkdtemp()), workers=2)
        cls.addClassCleanup(lambda: cls.reader_pool._pool is not None and cls.reader_pool._pool.shutdown())

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)  # a late structure.json
        root = pathlib.Path(self.temp.name)
        self.pdf = root / "doc.pdf"
        self.pdf.write_bytes(_text_pdf(self.PAGES))
        self.hash = "feedfacecafe0001"
        (root / "cache" / self.hash).mkdir(parents=True)
        # One pool for the class: spawning workers is the slow part.
        self.reader = self.reader_pool
        self.reader.root = root / "cache"
        self.reader._sizes.clear()
        self.extractions = []
        original = reader.Reader._extract_start

        def counted(this, pdf, index, count, urgent=False):
            self.extractions.append(index)
            return original(this, pdf, index, count, urgent)

        patcher = patch.object(reader.Reader, "_extract_start", counted)
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        self.temp.cleanup()

    def test_deferred_shell_never_waits_for_uncached_text(self):
        with patch.object(self.reader, "_extract_start", side_effect=AssertionError("text blocks paint")):
            shell = self.reader.shell(self.hash, self.pdf, "Doc", defer_text=True)
        self.assertEqual(shell.count("data-reader-pending"), self.PAGES)
        self.assertIn('data-reader-text="loading"', shell)
        self.assertFalse(self.reader.shell_path(self.hash).exists())
        self.reader.text_range(self.hash, self.pdf, 0)
        shell = self.reader.shell(self.hash, self.pdf, "Doc", defer_text=True)
        self.assertIn("Page 32<br>", shell)
        self.assertEqual(shell.count("data-reader-pending"), 8)

    def test_first_shell_has_first_range_only(self):
        shell = self.reader.shell(self.hash, self.pdf, "Doc")
        self.assertIsInstance(shell, str)
        self.assertEqual(self.extractions, [0])
        self.assertEqual(shell.count("data-reader-pending"), 8)
        self.assertIn("Page 32<br>", shell)
        self.assertNotIn("Page 33<br>", shell)
        self.assertIn('data-reader-text="loading"', shell)
        self.assertTrue((self.reader.entry_dir(self.hash) / "text" / "0.json").is_file())
        self.assertFalse(self.reader.shell_path(self.hash).exists())

    def test_opening_shell_keeps_the_complete_shell_and_only_includes_the_landing_page(self):
        path = self.reader.shell(self.hash, self.pdf, "Doc", near_pages=(35,))
        original = path.read_bytes()
        with patch.object(self.reader, "_start_range", side_effect=AssertionError("cache already warm")):
            shell = self.reader.opening_shell(self.hash, self.pdf, 35, lambda: "Doc")
            fallback = self.reader.opening_shell(self.hash, self.pdf, 1000, lambda: "Doc")
        self.assertIn("Page 35<br>", shell)
        self.assertNotIn("Page 34<br>", shell)
        self.assertIn("Page 1<br>", fallback)
        self.assertEqual(shell.count("data-reader-pending"), self.PAGES - 1)
        self.assertIn('data-reader-text="loading"', shell)
        self.assertIn(f'/r/{self.hash}/rev/{self.pdf.stat().st_mtime_ns}-{self.pdf.stat().st_size}/p/35/', shell)
        self.assertEqual(path.read_bytes(), original)

    def test_opening_prioritizes_landing_text_over_entire_ranges(self):
        submit = self.reader._submit
        events = []

        class Landing(concurrent.futures.Future):
            def result(self, timeout=None):
                events.append("landing")
                if timeout is not None and timeout < .015:
                    raise TimeoutError
                return ["Requested text"]

        def submit_page(task, *args, **kwargs):
            if task is reader.range_bodies:
                self.assertEqual(args[1:], (34, 35))
                return Landing()
            return submit(task, *args, **kwargs)

        with patch.object(self.reader, "_start_range", side_effect=lambda *args: events.append("range")), \
                patch.object(self.reader, "_submit", submit_page):
            shell = self.reader.opening_shell(self.hash, self.pdf, 35, lambda: "Doc")
        self.assertEqual(events, ["landing", "range"])
        self.assertEqual(shell.count("data-reader-pending"), self.PAGES - 1)
        self.assertIn("Requested text", shell)

    def test_opening_shell_leaves_slow_pages_pending_and_retryable(self):
        import concurrent.futures
        blocked = concurrent.futures.Future()
        submit = self.reader._submit

        def hold_page(task, *args, **kwargs):
            if task is reader.range_bodies:
                return blocked
            return submit(task, *args, **kwargs)

        with patch.object(self.reader, "_start_range") as start, patch.object(self.reader, "_submit", hold_page):
            shell = self.reader.opening_shell(self.hash, self.pdf, 35, lambda: "Doc")
        self.assertTrue(blocked.cancelled())
        self.assertEqual(shell.count("data-reader-pending"), self.PAGES)
        self.assertFalse(self.reader.shell_path(self.hash).exists())
        start.assert_called_once_with(self.hash, self.pdf, 1)
        first, pages = self.reader.text_range(self.hash, self.pdf, 1)
        self.assertIn("Page 35<br>", pages[35 - first])

    def test_look_ahead_follows_the_request_window_and_skips_existing_files(self):
        with patch.object(self.reader, "range_count", return_value=8), patch.object(self.reader, "_start_range") as start:
            self.reader.look_ahead(self.hash, self.pdf, 0)
            start.assert_called_once_with(self.hash, self.pdf, 4)
            start.reset_mock()
            self.reader.look_ahead(self.hash, self.pdf, 4)  # past the last range
            cached = self.reader._range_path(self.hash, 5)
            cached.parent.mkdir(parents=True, exist_ok=True)
            cached.touch()
            self.reader.look_ahead(self.hash, self.pdf, 1)
            start.assert_not_called()

    def test_requests_at_the_same_time_read_the_metadata_once(self):
        submit = self.reader._submit
        reads, waiting = [], threading.Barrier(5)

        def counted(task, *args, **kwargs):
            if task is pdfium_doc.metadata:
                reads.append(args)
            return submit(task, *args, **kwargs)

        key_lock = self.reader._key_lock

        def together(key):   # all have looked for the file before one makes it
            waiting.wait(10)
            return key_lock(key)

        with patch.object(self.reader, "_submit", counted), patch.object(self.reader, "_key_lock", together), \
                concurrent.futures.ThreadPoolExecutor(5) as pool:
            answers = list(pool.map(lambda _: self.reader.meta(self.hash, self.pdf), range(5)))
        self.assertEqual(len(reads), 1)
        self.assertIn("heading", answers[0])
        self.assertTrue(all(answer == answers[0] for answer in answers))

    def test_near_pages_add_their_range(self):
        shell = self.reader.shell(self.hash, self.pdf, "Doc", near_pages=(35,))
        self.assertEqual(sorted(self.extractions), [0, 1])
        self.assertIsInstance(shell, pathlib.Path)  # every range present: the complete shell
        text = shell.read_text(encoding="utf-8")
        self.assertNotIn("data-reader-pending", text)
        self.assertIn("Page 40<br>", text)

    def test_range_markup_matches_the_complete_shell(self):
        first, pages = self.reader.text_range(self.hash, self.pdf, 1)
        self.assertEqual((first, len(pages)), (33, 8))
        layers = pdfium_doc.pages_layer(str(self.pdf), 32, 40)
        self.assertEqual(pages, [markup.page_body(page.lines, page.links) for page in layers])
        with self.assertRaises(IndexError):
            self.reader.text_range(self.hash, self.pdf, 2)
        with self.assertRaises(IndexError):
            self.reader.text_range(self.hash, self.pdf, -1)

    def test_concurrent_requests_extract_once(self):
        with concurrent.futures.ThreadPoolExecutor(6) as pool:
            results = list(pool.map(lambda _: self.reader.text_range(self.hash, self.pdf, 1), range(6)))
        self.assertEqual(self.extractions, [1])
        self.assertTrue(all(result == results[0] for result in results))
        self.reader.text_range(self.hash, self.pdf, 1)
        self.assertEqual(self.extractions, [1])  # from disk

    def test_last_range_completes_the_shell(self):
        self.assertIsInstance(self.reader.shell(self.hash, self.pdf, "Doc"), str)
        self.reader.text_range(self.hash, self.pdf, 1)
        self.reader.finish_shell(self.hash, self.pdf, "Doc")
        shell = self.reader.shell(self.hash, self.pdf, "Doc")
        self.assertIsInstance(shell, pathlib.Path)
        self.assertEqual(self.extractions, [0, 1])
        stat = self.pdf.stat()
        layers = pdfium_doc.pages_layer(str(self.pdf), 0, 40)
        expected = markup.build_shell(
            self.hash, "Doc", pdfium_doc.page_sizes(str(self.pdf)), pdfium_doc.outline(str(self.pdf)),
            [page.lines for page in layers], [page.links for page in layers])
        self.assertEqual(shell.read_text(encoding="utf-8"), expected.replace(
            f"/r/{self.hash}/p/", f"/r/{self.hash}/rev/{stat.st_mtime_ns}-{stat.st_size}/p/"))

    def test_partial_and_stale_ranges_do_not_publish_or_reextract(self):
        self.reader.text_range(self.hash, self.pdf, 0)
        self.reader.finish_shell(self.hash, self.pdf, lambda: self.fail("premature title lookup"))
        self.assertFalse(self.reader.shell_path(self.hash).exists())
        self.reader.text_range(self.hash, self.pdf, 1)
        stat = self.pdf.stat()
        os.utime(self.pdf, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))
        self.reader.sizes(self.pdf)  # the new revision needs a fresh page count
        with patch.object(self.reader, "_submit", side_effect=AssertionError("stale ranges must not start a build")):
            self.reader.finish_shell(self.hash, self.pdf, lambda: "Doc")
        self.assertFalse(self.reader.shell_path(self.hash).exists())
        self.assertEqual(self.extractions, [0, 1])

    def test_invalidation(self):
        self.reader.shell(self.hash, self.pdf, "Doc", near_pages=(35,))
        self.assertEqual(sorted(self.extractions), [0, 1])
        # A new title rebuilds the shell from the cached ranges.
        shell = self.reader.shell(self.hash, self.pdf, "Renamed")
        self.assertIn("<title>Renamed</title>", shell.read_text(encoding="utf-8"))
        self.assertEqual(sorted(self.extractions), [0, 1])
        # A changed source invalidates shell and ranges.
        stat = self.pdf.stat()
        os.utime(self.pdf, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))
        self.assertIsInstance(self.reader.shell(self.hash, self.pdf, "Renamed"), str)
        self.assertEqual(sorted(self.extractions), [0, 0, 1])
        # So does a change to the code that writes the text.
        with patch.object(reader, "TEXT_VERSION", "changed"):
            self.reader.text_range(self.hash, self.pdf, 0)
        self.assertEqual(sorted(self.extractions), [0, 0, 0, 1])

    def test_deleted_entry_is_not_recreated(self):
        import shutil
        shutil.rmtree(self.reader.root / self.hash)
        self.reader.text_range(self.hash, self.pdf, 1)
        self.assertFalse((self.reader.root / self.hash).exists())

    def test_crashing_page_loses_its_text_only(self):
        with patch.dict(os.environ, {"PDFV_TEST_CRASH_PAGE": "35"}), \
                patch.object(reader, "range_bodies", crashing_bodies):
            # Fresh workers read the environment variable.
            self.reader._pool = None
            first, pages = self.reader.text_range(self.hash, self.pdf, 1)
        self.assertEqual(first, 33)
        self.assertEqual([page.failed for page in pages], [page == 2 for page in range(8)])  # page 35
        self.assertIn("Page 34<br>", pages[1])
        self.assertIn("Page 40<br>", pages[7])
        # Not cached, so the next request extracts again, on a working pool.
        self.assertFalse((self.reader.entry_dir(self.hash) / "text" / "1.json").exists())
        self.reader._pool = None
        _, pages = self.reader.text_range(self.hash, self.pdf, 1)
        self.assertIn("Page 35<br>", pages[2])
        self.assertTrue((self.reader.entry_dir(self.hash) / "text" / "1.json").exists())

    def test_unreadable_page_is_reported_and_read_again(self):
        with patch.object(pdfium_doc, "_page_lines", side_effect=RuntimeError("no text")), \
                self.assertLogs("pdfv.pdfium", "ERROR"):
            self.assertEqual([page.failed for page in pdfium_doc.pages_layer(str(self.pdf), 0, 2)], [True, True])
        import main
        with patch.object(main, "reader", self.reader), patch.object(main, "_reader_source", return_value=self.pdf), \
                patch.dict(os.environ, {"PDFV_TEST_FAIL_PAGE": "35"}), patch.object(reader, "range_bodies", failing_bodies):
            self.reader._pool = None
            answer = json.loads(main.reader_text(self.hash, 1, BackgroundTasks()).body)
        self.assertEqual((answer["failed"], answer["pages"][2]), ([35], ""))
        self.assertIn("Page 34<br>", answer["pages"][1])
        # Not cached: the next open gets the page.
        self.reader._pool = None
        _, pages = self.reader.text_range(self.hash, self.pdf, 1)
        self.assertIn("Page 35<br>", pages[2])

    def test_an_unreadable_page_does_not_keep_a_scan_beside_it_from_recognition(self):
        pages = {"PDFV_TEST_FAIL_PAGE": "33", "PDFV_TEST_SCAN_PAGE": "34"}
        with patch.dict(os.environ, pages), patch.object(reader, "range_bodies", failing_bodies):
            self.reader._pool = None
            self.reader.text_range(self.hash, self.pdf, 1)
            self.assertEqual(self.reader.ocr_pages(self.hash, self.pdf, "Doc"), [34])

    def test_waiting_for_recognition_does_not_read_a_lost_page_again(self):
        pages = {"PDFV_TEST_FAIL_PAGE": "3", "PDFV_TEST_SCAN_PAGE": "2"}
        with patch.dict(os.environ, pages), patch.object(reader, "range_bodies", failing_bodies), \
                patch.object(ocr, "unavailable_reason", return_value="off"):
            self.reader._pool = None
            answers = [self.reader.ocr_status(self.hash, self.pdf, "Doc", [2], wait=0) for _ in range(3)]
        self.assertEqual(self.extractions, [0])
        self.assertEqual([answer["pages"]["2"]["state"] for answer in answers], ["unavailable"] * 3)

    def test_crash_during_shell_is_not_cached(self):
        with patch.dict(os.environ, {"PDFV_TEST_CRASH_PAGE": "3"}), \
                patch.object(reader, "range_bodies", crashing_bodies):
            self.reader._pool = None
            shell = self.reader.shell(self.hash, self.pdf, "Doc", near_pages=(35,))
        self.assertIsInstance(shell, str)  # complete but degraded: not written
        self.assertNotIn("Page 3<br>", shell)
        self.assertIn("Page 4<br>", shell)
        self.assertFalse(self.reader.shell_path(self.hash).exists())
        self.reader._pool = None
        self.assertIsInstance(self.reader.shell(self.hash, self.pdf, "Doc"), pathlib.Path)

    def test_urgent_tasks_run_first(self):
        """A page render submitted after a backlog of text tasks runs first."""
        # Priority specifies dispatch order, not completion order across workers.
        # A controllable pool keeps one slot occupied until we release it and
        # records submissions before any PDFium/process scheduling can interfere.
        submitted = []
        condition = threading.Condition()

        class Pool:
            def submit(self, fn, *args):
                future = concurrent.futures.Future()
                with condition:
                    submitted.append(future)
                    condition.notify_all()
                return future

        def dispatched(count):
            with condition:
                self.assertTrue(condition.wait_for(lambda: len(submitted) == count, timeout=5))
                return submitted[-1]

        with patch.object(self.reader, "pool", return_value=Pool()):
            with self.reader._queued:
                self.reader._active = self.reader.workers
            background = [self.reader._submit(pdfium_doc.page_sizes, str(self.pdf), urgent=False) for _ in range(3)]
            ocr_task = self.reader._submit(pdfium_doc.page_sizes, str(self.pdf), priority=2)
            urgent = self.reader._submit(pdfium_doc.page_sizes, str(self.pdf))
            with self.reader._queued:
                self.reader._active -= 1  # exactly one slot, throughout the test
                self.reader._queued.notify_all()
            for index, expected in enumerate([urgent, *background, ocr_task], 1):
                inner = dispatched(index)
                self.assertTrue(expected.running())
                self.assertFalse(expected.done())
                inner.set_result(index)
                self.assertEqual(expected.result(timeout=5), index)
            with self.reader._queued:
                self.reader._active -= self.reader.workers - 1


class RouteTest(unittest.TestCase):
    def setUp(self):
        import main
        self.main = main
        self.temp = tempfile.TemporaryDirectory()
        root = pathlib.Path(self.temp.name)
        self.pdf = root / "doc.pdf"
        self.pdf.write_bytes(_text_pdf(TextRangeTest.PAGES))
        self.hash = "feedfacecafe0002"
        (root / "cache" / self.hash).mkdir(parents=True)
        self.reader = reader.Reader(root / "cache", workers=2)
        for target, name, value in ((main, "reader", self.reader),
                                    (main, "_reader_source", lambda _h: self.pdf),
                                    (main, "_saved_page", lambda _h: None),
                                    (main.catalog, "entry_name", lambda _h: "Doc")):
            patcher = patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def tearDown(self):
        if self.reader._pool is not None:
            self.reader._pool.shutdown()
        self.temp.cleanup()

    def test_shell_then_ranges_then_complete_shell(self):
        from fastapi import BackgroundTasks
        response = self.main.reader_shell(self.hash, BackgroundTasks())
        self.assertNotIsInstance(response, self.main.FileResponse)
        self.assertIn(b'data-reader-text="loading"', response.body)
        self.assertEqual(response.body.count(b"data-reader-pending"), TextRangeTest.PAGES)
        tasks = BackgroundTasks()
        first = json.loads(self.main.reader_text(self.hash, 0, tasks).body)
        self.assertEqual((first["first"], len(first["pages"])), (1, 32))
        response = self.main.reader_text(self.hash, 1, tasks)
        data = json.loads(response.body)
        self.assertEqual(data["first"], 33)
        self.assertEqual(len(data["pages"]), 8)
        self.assertEqual(response.headers["cache-control"], "no-cache")
        for task in tasks.tasks:
            task.func(*task.args, **task.kwargs)  # finish_shell
        response = self.main.reader_shell(self.hash, BackgroundTasks())
        self.assertIsInstance(response, self.main.FileResponse)

    def test_missing_range_is_404(self):
        from fastapi import BackgroundTasks, HTTPException
        with self.assertRaises(HTTPException) as caught:
            self.main.reader_text(self.hash, 5, BackgroundTasks())
        self.assertEqual(caught.exception.status_code, 404)


class SavedPageTest(unittest.TestCase):
    def test_saved_page(self):
        import main
        self.main = main
        with patch.object(self.main.state, "get_all", return_value={"position": {"value": {"page": 35}, "ts": 1}}):
            self.assertEqual(self.main._saved_page("abc"), 35)
        with patch.object(self.main.state, "get_all", return_value={"position": {"value": {"page": 1}, "ts": 1}}):
            self.assertIsNone(self.main._saved_page("abc"))
        with patch.object(self.main.state, "get_all", side_effect=ValueError("bad hash")):
            self.assertIsNone(self.main._saved_page("abc"))


if __name__ == "__main__":
    unittest.main()
