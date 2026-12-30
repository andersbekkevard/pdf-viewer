"""Which characters of a level page make one line, and its pieces.

A highlight is drawn over the piece as wide as the piece says, so a piece that
runs across a gap, or a line of two rows, puts it beside the letters.
"""
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import pdfium_doc
from tests.test_reader import _pdf

# The codes of the test font: capitals by themselves, the others as given.
OTHER = {1: "\u0301", **{2 + i: chr(0x5D0 + i) for i in range(27)}}


def _stream(body: bytes) -> bytes:
    return b"<< /Length %d >>\nstream\n" % len(body) + body + b"\nendstream"


def page_pdf(content: str) -> bytes:
    """A page with Helvetica as /H and, as /U, a font of any letters by the
    codes above, each 600 wide but the accent, which has no width."""
    names = {**{i: chr(i) for i in range(32, 91)}, **OTHER}   # a table holds 100
    table = "".join(f"<{code:04X}> <{ord(ch):04X}>\n" for code, ch in names.items())
    cmap = ("/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def "
            f"1 begincodespacerange <0000> <FFFF> endcodespacerange {len(names)} beginbfchar\n{table}"
            "endbfchar endcmap end end")
    return _pdf([
        b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R "
        b"/Resources << /Font << /H 5 0 R /U 6 0 R >> >> >>",
        _stream(content.encode()), b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Type /Font /Subtype /Type0 /BaseFont /Arial /Encoding /Identity-H /DescendantFonts [7 0 R] /ToUnicode 9 0 R >>",
        b"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Arial /FontDescriptor 8 0 R /DW 600 /W [1 [0]] "
        b"/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>",
        b"<< /Type /FontDescriptor /FontName /Arial /Flags 4 /FontBBox [0 -200 1000 900] /Ascent 900 "
        b"/Descent -200 /CapHeight 700 /ItalicAngle 0 /StemV 80 >>",
        _stream(cmap.encode())])


def show(x: float, y: float, text: str, back: int = 0) -> str:
    """Text in /U. Each letter moves back by `back` thousandths of its size."""
    codes = {ch: code for code, ch in OTHER.items()}
    return f"BT /U 12 Tf {x} {y} Td [{f' {back} '.join(f'<{codes.get(ch, ord(ch)):04X}>' for ch in text)}] TJ ET\n"


class TextLinesTest(unittest.TestCase):
    def lines(self, content: str) -> list[dict]:
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "page.pdf"
            path.write_bytes(page_pdf(content))
            return pdfium_doc.page_text(str(path), 0)

    def test_a_wide_gap_after_a_line_that_ends_in_a_hyphen_is_kept(self):
        def second(end):
            first, line = self.lines("BT /H 12 Tf 72 700 Td (The numbers in the last column are the ones gener%s) Tj "
                                     "0 -14 Td (ated by it) Tj 200 0 Td (\\(3\\)) Tj ET" % end)
            self.assertGreater(line["y"], first["y"])
            return line["segs"]
        self.assertEqual([seg["t"] for seg in second("")], ["ated by it", "(3)"])
        self.assertEqual(second("-"), second(""))

    def test_two_hebrew_rows_with_a_hyphen_between_them_are_not_one_line(self):
        # Each letter drawn to the left of the one before it, as LuaTeX does.
        # PDFium turns the letters of the broken word around, across the rows.
        lines = self.lines(show(400, 700, "אבגדהו-", 1200) + show(400, 686, "זחטיךכ", 1200))
        found = {round(line["y"]): (line["segs"][0]["t"], round(line["segs"][0]["w"], 1)) for line in lines}
        self.assertEqual(found, {81: ("-והדגבא", 50.4), 95: ("כךיטחז", 43.2)})
        self.assertTrue(all(line["rtl"] for line in lines))

    def test_an_accent_without_a_width_is_kept_wherever_it_stands(self):
        text = "\u0301AB \u0301ABA\u0301"
        line, = self.lines(show(72, 700, text))
        self.assertEqual(line["segs"][0]["t"], text)


class FontStyleTest(unittest.TestCase):
    """The fallback font of a line. PDF font flags (0 here) seldom say it."""

    def test_a_style_is_not_read_out_of_the_middle_of_another_word(self):
        for name, style in (("DigitalSans-Regular", ""), ("DigitalSans-Italic", "i"), ("Capitals", ""), ("Calibri-Italic", "i"),
                            ("MonotypeCorsiva", ""), ("DejaVuSansMono", "m"), ("SFMono-Regular", "m")):
            with self.subTest(name):
                self.assertEqual(pdfium_doc.font_style(name, 0, 400), style)

    def test_the_fonts_of_tex_are_known_in_each_shape(self):
        for name, style in (("CMTT10", "m"), ("CMITT10", "mi"), ("CMSLTT10", "mi"), ("CMCSC10", "s"),
                            ("CMR10", "s"), ("CMSL10", "si"), ("CMSS10", "")):
            with self.subTest(name):
                self.assertEqual(pdfium_doc.font_style(name, 0, 400), style)


if __name__ == "__main__":
    unittest.main()
