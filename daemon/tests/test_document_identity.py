"""What a tab shows for a document: its title, its address and its icon."""
from __future__ import annotations

import pathlib
import re
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import main
import pdfium_doc
import markup
from catalog import CacheCatalog
from tests.test_reader import _pdf


def _page_pdf(content: bytes, box: bytes = b"0 0 612 792", rotate: int = 0) -> bytes:
    """One US-letter page drawing `content` with Helvetica as /F1. In /F2 the
    letter A stands for an italic A of mathematics."""
    italic = b"1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <D835DC34> endbfchar"
    return _pdf([
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [" + box + b"] /Rotate %d /Contents 4 0 R " % rotate +
        b"/Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 7 0 R >>",
        b"<< /Length %d >>\nstream\n" % len(italic) + italic + b"\nendstream",
    ])


def _text(size: int, y: int, text: str) -> bytes:
    return b"BT /F1 %d Tf 72 %d Td (%s) Tj ET\n" % (size, y, text.encode())


BODY = b"".join(_text(10, 560 - 12 * i, "Body text of the paper, line %d, set in ten point type." % i)
                for i in range(30))
PAPER = _text(20, 720, "Scaling Discovery") + _text(20, 696, "Requires Forgetting") + BODY
CAPS = _text(18, 720, "THE CURIOUS CASE OF NEURAL") + _text(18, 698, "TEXT DEGENERATION") + BODY
SHEET = BODY
# A chart: a plot frame around ten coloured bars, and its caption below.
CHART = b"0 0 0 RG 1 w 100 395 430 260 re S\n" + b"".join(b"%.2f 0.3 0.8 rg %d 400 30 %d re f\n" % (i / 10, 120 + 40 * i, 60 + 15 * i)
                 for i in range(10)) + _text(10, 380, "Figure 1: a chart.")


class _Files(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)

    def write(self, data: bytes) -> str:
        path = pathlib.Path(self._tmp.name) / f"{len(list(pathlib.Path(self._tmp.name).iterdir()))}.pdf"
        path.write_bytes(data)
        return str(path)


class HeadingTest(_Files):
    def test_the_largest_text_on_the_first_page_is_its_title(self):
        self.assertEqual(pdfium_doc.heading(self.write(_page_pdf(PAPER))), "Scaling Discovery Requires Forgetting")

    def test_an_all_capitals_title_is_set_in_title_case(self):
        self.assertEqual(pdfium_doc.heading(self.write(_page_pdf(CAPS))),
                         "The Curious Case of Neural Text Degeneration")

    def test_a_page_in_one_size_has_no_heading(self):
        self.assertIsNone(pdfium_doc.heading(self.write(_page_pdf(SHEET))))

    def test_the_title_is_found_wherever_the_page_has_its_origin(self):
        banner = _text(24, 40, "Footer Banner")
        for low in (0, 1000, -792):
            with self.subTest(low):
                moved = b"1 0 0 1 0 %d cm\n" % low + PAPER + banner
                page = _page_pdf(moved, b"0 %d 612 %d" % (low, low + 792))
                self.assertEqual(pdfium_doc.heading(self.write(page)), "Scaling Discovery Requires Forgetting")

    def test_the_title_of_a_page_that_is_turned_to_be_read(self):
        # Slides are often upright pages, drawn on their side.
        for rotate, turn in ((90, b"0 1 -1 0 792 0 cm\n"), (180, b"-1 0 0 -1 612 792 cm\n"),
                             (270, b"0 -1 1 0 -180 792 cm\n")):
            with self.subTest(rotate):
                self.assertEqual(pdfium_doc.heading(self.write(_page_pdf(turn + PAPER, rotate=rotate))),
                                 "Scaling Discovery Requires Forgetting")

    def test_a_word_broken_at_the_end_of_a_title_line_is_whole(self):
        for title in (_text(20, 720, "Representation Learn-") + _text(20, 696, "ing with Graphs"),
                      b"BT /F1 20 Tf 72 720 Td (Representation Learn-) Tj 0 -24 Td (ing with Graphs) Tj ET\n"):
            self.assertEqual(pdfium_doc.heading(self.write(_page_pdf(title + BODY))),
                             "Representation Learning with Graphs")
        title = _text(20, 720, "Machine Learning-") + _text(20, 696, "Accelerated Scheduling")
        self.assertEqual(pdfium_doc.heading(self.write(_page_pdf(title + BODY))), "Machine Learning-Accelerated Scheduling")
        title = _text(20, 720, "Galactic Dynamos in the no-") + _text(20, 696, "z Approximation")
        self.assertEqual(pdfium_doc.heading(self.write(_page_pdf(title + BODY))), "Galactic Dynamos in the no-z Approximation")

    def test_a_mathematical_letter_in_a_title_is_kept(self):
        title = b"BT /F1 20 Tf 72 720 Td (The ) Tj /F2 20 Tf (A) Tj /F1 20 Tf ( Algebra of Things) Tj ET\n"
        self.assertEqual(pdfium_doc.heading(self.write(_page_pdf(title + BODY))), "The \U0001d434 Algebra of Things")

    def test_a_title_may_begin_with_a_year_but_not_with_a_section_number(self):
        for title, found in (("2024 Annual Report", "2024 Annual Report"), ("3 Results", None), ("2.1 Results", None)):
            with self.subTest(title):
                self.assertEqual(pdfium_doc.heading(self.write(_page_pdf(_text(20, 720, title) + BODY))), found)

    def test_metadata_carries_the_heading(self):
        self.assertEqual(pdfium_doc.metadata(self.write(_page_pdf(PAPER)))["heading"],
                         "Scaling Discovery Requires Forgetting")


class FigureIconTest(_Files):
    def test_a_chart_becomes_a_square_png(self):
        data = pdfium_doc.figure_icon(self.write(_page_pdf(CHART)), 64)
        self.assertIsNotNone(data)
        self.assertTrue(data.startswith(b"\x89PNG"))
        from PIL import Image
        import io
        self.assertEqual(Image.open(io.BytesIO(data)).size, (64, 64))

    def test_a_page_of_text_has_no_figure(self):
        self.assertIsNone(pdfium_doc.figure_icon(self.write(_page_pdf(PAPER)), 64))


class TitleTest(unittest.TestCase):
    def test_the_printed_title_names_a_document_without_metadata(self):
        self.assertEqual(CacheCatalog.display_title("2610.20563v1", "https://arxiv.org/pdf/2610.20563v1.pdf",
                                                    None, "Scaling Discovery Requires Forgetting"),
                         "Scaling Discovery Requires Forgetting")

    def test_metadata_title_wins_over_the_printed_one(self):
        self.assertEqual(CacheCatalog.display_title("x", "/d/x.pdf", "Meta Title", "Printed Title"), "Meta Title")

    def test_a_junk_metadata_title_falls_back_to_the_printed_one(self):
        self.assertEqual(CacheCatalog.display_title("entropy", "/d/entropy.pdf", "shannon1948.dvi",
                                                    "A Mathematical Theory of Communication"),
                         "A Mathematical Theory of Communication")

    def test_a_download_named_by_the_server_is_not_a_rename(self):
        self.assertEqual(CacheCatalog.display_title("2610.20563v1", "https://arxiv.org/pdf/2610.20563",
                                                    "Scaling Discovery Requires Forgetting", None,
                                                    "/c/h/_source/2610.20563v1.pdf"),
                         "Scaling Discovery Requires Forgetting")

    def test_a_renamed_document_keeps_its_name(self):
        self.assertEqual(CacheCatalog.display_title("Mine", "/d/x.pdf", None, "Printed Title"), "Mine")


class AddressTest(unittest.TestCase):
    def test_slug(self):
        self.assertEqual(markup.slug("Scaling Discovery Requires Forgetting"), "scaling-discovery-requires-forgetting")
        self.assertEqual(markup.slug("Auditable Human–Agent Teams: X-Ray Café"), "auditable-human-agent-teams-x-ray-cafe")
        self.assertEqual(markup.slug("Résumé of Schrödinger operators"), "resume-of-schrodinger-operators")
        self.assertEqual(markup.slug("∑∏"), "")
        self.assertEqual(markup.slug("OCR"), "ocr-pdf")
        for route in main.app.routes:  # a title must not land on a route of its own document
            if name := re.fullmatch(r"/r/\{hash_\}/([a-z]+)", getattr(route, "path", "")):
                self.assertNotEqual(markup.slug(name[1]), name[1])

    def test_a_long_title_is_cut_at_a_word(self):
        out = markup.slug("The Optimizer Is the Agent: Reasoning-Driven Search across Prompts, Programs, "
                          "and ML Workflows")
        self.assertLessEqual(len(out), markup.SLUG_MAX_LEN)
        self.assertFalse(out.endswith("-"))
        self.assertTrue("reasoning-driven-search-across-prompts".startswith(out[len("the-optimizer-is-the-agent-"):][:5]))

    def test_shell_puts_the_titled_address_and_icon_in_the_head(self):
        html = markup.shell_html("abcdef0123456789", "Scaling Discovery", [(612, 792)], [], ["<div></div>"])
        self.assertIn('"/r/abcdef0123456789/scaling-discovery"', html)
        self.assertIn('href="/r/abcdef0123456789/icon?v=', html)

    def test_monogram(self):
        svg = markup.monogram_svg("attention is all you need", "abc")
        self.assertIn(">A</text>", svg)
        self.assertNotEqual(markup.monogram_svg("A", "abc"), markup.monogram_svg("A", "abd"))


if __name__ == "__main__":
    unittest.main()
