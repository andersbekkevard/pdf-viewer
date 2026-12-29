"""What holds for the text of any page, checked on random pages.

Lines of words, exponents, table columns, turned labels and Hebrew, at random
places and in random order: no character is lost or invented, and what the
page prints on one row is one line. A failure prints its seed; repeat it with
PDFV_TEXT_SEED=<n>.
"""
import collections
import os
import pathlib
import random
import re
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import pdfium_doc
from test_reader import _pdf

RUNS = 150
WORDS = "the reader opens every page of a paper and keeps its place in text figures or tables".split()
HEBREW = ["שלום", "עולם", "טקסט", "ספר"]
# Hebrew letters as single codes 1-27, so the PDF needs no font file.
LETTERS = [chr(0x5D0 + i) for i in range(27)]
TO_UNICODE = (b"/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /H def /CMapType 2 def "
              b"1 begincodespacerange <00> <FF> endcodespacerange 27 beginbfchar\n"
              + b"".join(b"<%02X> <%04X>\n" % (i + 1, ord(ch)) for i, ch in enumerate(LETTERS))
              + b"endbfchar endcmap end end")


def page_pdf(stream: bytes) -> bytes:
    return _pdf([
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R "
        b"/Resources << /Font << /F 5 0 R /H 6 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 1 /LastChar 27 /Widths ["
        + b" 500" * 27 + b"] /ToUnicode 7 0 R >>",
        b"<< /Length %d >>\nstream\n" % len(TO_UNICODE) + TO_UNICODE + b"\nendstream",
    ])


def show(x: float, y: float, text: str, size: float = 11, font: str = "F", turned: bool = False) -> str:
    if font == "H":  # the glyphs stand left to right, so the last letter comes first
        text = "".join(f"{LETTERS.index(ch) + 1:02x}" for ch in reversed(text))
        string = f"<{text}>"
    else:
        string = f"({text})"
    matrix = f"0 1 -1 0 {x:.2f} {y:.2f}" if turned else f"1 0 0 1 {x:.2f} {y:.2f}"
    return f"BT /{font} {size} Tf {matrix} Tm {string} Tj ET\n"


def random_page(rng: random.Random) -> tuple[bytes, list[str], str]:
    """(PDF, the rows that must each stay one line, every character shown)."""
    parts, rows, shown = [], [], ""
    y = 740.0
    while y > 80:
        kind = rng.choice(("words", "words", "exponent", "columns", "hebrew"))
        x = rng.uniform(60, 120)
        if kind == "words":
            text = " ".join(rng.choices(WORDS, k=rng.randint(1, 9)))
            parts.append(show(x, y, text))
            rows.append(text)
            shown += text
        elif kind == "exponent":
            # As typesetters write it: the line, the raised digit, the rest of the
            # line. Digits of Helvetica are 0.556 em wide, its space 0.278. Not
            # in `rows`: PDFium at times ends the line at the exponent (TODO.md).
            base, power, rest = str(rng.randint(2, 99)), str(rng.randint(2, 9)), rng.choice(WORDS)
            raised = x + 0.556 * 11 * len(base)
            parts.append(show(x, y, base) + show(raised, y + 4, power, 7)
                         + show(raised + 0.556 * 7 + 0.278 * 11, y, rest))
            shown += base + power + rest
        elif kind == "columns":
            for column in range(rng.randint(2, 3)):
                text = rng.choice(WORDS)
                parts.append(show(x + 150 * column, y, text))
                rows.append(text)
                shown += text
        else:
            text = rng.choice(HEBREW)
            parts.append(show(x, y, text, font="H"))
            rows.append(text)
            shown += text
        y -= rng.uniform(18, 40)
    for x in rng.sample((20, 580), rng.randint(0, 2)):
        text = " ".join(rng.choices(WORDS, k=3))
        parts.append(show(x, rng.uniform(100, 500), text, turned=True))
        rows.append(text)
        shown += text
    rng.shuffle(parts)
    return page_pdf("".join(parts).encode()), rows, shown


def line_text(line: dict) -> str:
    return "".join((" " if segment.get("sp") else "") + segment["t"] for segment in line["segs"])


def letters(text: str) -> collections.Counter:
    return collections.Counter(re.sub(r"\s", "", text))


class RandomPagesTest(unittest.TestCase):
    def test_no_character_is_lost_and_a_row_is_a_line(self):
        only = os.environ.get("PDFV_TEXT_SEED")
        with tempfile.TemporaryDirectory() as temp:
            for seed in [int(only)] if only else range(RUNS):
                pdf, rows, shown = random_page(random.Random(seed))
                path = pathlib.Path(temp) / f"{seed}.pdf"
                path.write_bytes(pdf)
                lines = [line_text(line) for line in pdfium_doc.page_text(str(path), 0)]
                with self.subTest(seed=seed):
                    self.assertEqual(letters("".join(lines)), letters(shown))
                    joined = collections.Counter(" ".join(line.split()) for line in lines)
                    for row, count in collections.Counter(rows).items():
                        whole = sum(n * line.count(row) for line, n in joined.items())
                        self.assertGreaterEqual(whole, count, f"{row!r} is in pieces: {lines}")


if __name__ == "__main__":
    unittest.main()
