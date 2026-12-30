"""Text that is not level: chart axis labels, watermarks, askew scans.

A selection is drawn over these lines, so a label must be one line at its
own angle, not a flight of steps across the text around it.
"""
import math
import pathlib
import re
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import pdfium_doc
import markup


def pdf(stream: str, rotate: int = 0) -> bytes:
    body = stream.encode("latin-1")
    parts = (b"<</Type/Catalog/Pages 2 0 R>>", b"<</Type/Pages/Kids[3 0 R]/Count 1>>",
             b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Rotate %d/Contents 4 0 R"
             b"/Resources<</Font<</F 5 0 R>>>>>>" % rotate,
             b"<</Length %d>>stream\n%sendstream" % (len(body), body),
             b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>")
    objects = b"".join(b"%d 0 obj%sendobj\n" % (i, part) for i, part in enumerate(parts, 1))
    return b"%PDF-1.4\n" + objects + b"trailer<</Root 1 0 R>>\n%%EOF\n"


def show(x, y, angle, *texts, size=10):
    """Texts drawn one after another along a baseline `angle` degrees up."""
    c, s = math.cos(math.radians(angle)), math.sin(math.radians(angle))
    draws = " ".join(f"({text}) Tj" for text in texts)
    return f"BT /F {size} Tf {c:.5f} {s:.5f} {-s:.5f} {c:.5f} {x} {y} Tm {draws} ET\n"


class SlantedTextTests(unittest.TestCase):
    def lines(self, stream, rotate=0):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "page.pdf"
            path.write_bytes(pdf(stream, rotate))
            return pdfium_doc.page_text(str(path), 0)

    @staticmethod
    def texts(lines):
        return ["".join(seg["t"] for seg in line["segs"]) for line in lines]

    def test_a_label_at_any_angle_is_one_line_on_its_baseline(self):
        for angle in (90, 60, 45, 30, -30, -45, -60, -90, 135, -135):
            with self.subTest(angle=angle):
                body = show(50, 700, 0, "Body text above") + show(300, 400, angle, "Second method") \
                    + show(50, 100, 0, "Body text below")
                above, label, below = self.lines(body)
                self.assertEqual(self.texts([above, label, below]),
                                 ["Body text above", "Second method", "Body text below"])
                turn = label.get("turn") or 90 * label["dir"]
                self.assertAlmostEqual(turn, -angle % 360, places=1)
                level = self.lines(show(300, 400, 0, "Second method"))[0]
                self.assertAlmostEqual(label["h"], level["h"], delta=0.1)
                self.assertAlmostEqual(label["segs"][0]["w"], level["segs"][0]["w"], delta=0.1)
                # From the line's top-left corner, its height down to the
                # descenders: the baseline must pass through (300, 400).
                rad = math.radians(turn)
                drop = level["y"] - 400   # top of the line above the baseline
                self.assertAlmostEqual(label["x"] + drop * math.sin(rad), 300, delta=0.2)
                self.assertAlmostEqual(label["y"] - drop * math.cos(rad), 400, delta=0.2)

    def test_words_drawn_in_pieces_keep_their_spaces_and_no_others(self):
        for angle in (90, 45, -45, 52):
            with self.subTest(angle=angle):
                label = self.lines(show(300, 400, angle, "Acc", "ur", "acy", " on", " held out", " data"))
                self.assertEqual(self.texts(label), ["Accuracy on held out data"])

    def test_letters_set_apart_are_not_words(self):
        for angle in (90, 45):
            with self.subTest(angle=angle):
                label = self.lines("3 Tc " + show(300, 400, angle, "SPACED OUT"))
                self.assertEqual(self.texts(label), ["SPACED OUT"])

    def test_labels_side_by_side_stay_apart_and_in_order(self):
        names = ["First method", "Second method", "Third method"]
        for angle in (90, 45, -45):
            with self.subTest(angle=angle):
                stream = "".join(show(150 + 60 * i, 300, angle, name) for i, name in enumerate(names))
                self.assertEqual(self.texts(self.lines(stream)), names)

    def test_a_single_slanted_letter_is_not_level_text(self):
        line = self.lines(show(300, 400, 90, "A") + show(50, 100, 0, "Body text"))[0]
        self.assertEqual(line["dir"], 3)

    def test_a_sum_sign_with_its_limit_is_not_slanted(self):
        # A drag that starts on it must go on over the level text around it.
        sign = self.lines(show(300, 400, 0, "S", size=20) + show(303, 425, 0, "t", size=8))
        self.assertEqual("".join(self.texts(sign)), "St")
        for line in sign:
            self.assertNotIn("turned", markup.line_html(line))
        label = self.lines(show(300, 400, 90, "St"))[0]
        self.assertIn("turned", markup.line_html(label))

    def test_upside_down_text_is_turned(self):
        # As on a folded name plate. It must not lie over the level text, or
        # take part in a drag that starts there.
        name, body = self.lines(show(400, 500, 180, "Ada Lovelace") + show(50, 100, 0, "Body text"))
        self.assertEqual(name["dir"], 2)
        self.assertIn('class="t turned"', markup.line_html(name))
        self.assertIn('class="t"', markup.line_html(body))

    def test_a_scan_slightly_askew_stays_level(self):
        lines = self.lines(show(50, 700, 0.6, "A line of a page that lay askew"))
        self.assertEqual(self.texts(lines), ["A line of a page that lay askew"])
        self.assertNotIn("turned", markup.line_html(lines[0]))
        self.assertNotIn("transform", markup.line_html(lines[0]))
        lines = self.lines(show(50, 700, 3, "A line of a page that lay askew"))
        self.assertEqual(self.texts(lines), ["A line of a page that lay askew"])
        self.assertIn("transform:rotate(-3deg)", markup.line_html(lines[0]))
        self.assertNotIn("turned", markup.line_html(lines[0]))

    def test_words_of_a_scan_at_angles_of_their_own_stay_one_line(self):
        words = ["Every", "word", "has", "its", "own", "angle"]
        for angles in ((1.1, 1.3, 1.2, 1.4, 1.1, 1.3), (0.8, 1.1, 0.9, 1.2, 0.95, 1.05), (89.8, 90, 90.2, 89.9, 90.1, 90)):
            with self.subTest(angles=angles):
                stream, x, y = "", 60.0, 100.0
                for word, angle in zip(words, angles, strict=True):
                    stream += show(round(x, 2), round(y, 2), angle, word)
                    x += 36 * math.cos(math.radians(angle))
                    y += 36 * math.sin(math.radians(angle))
                html = "".join(map(markup.line_html, self.lines(stream)))
                self.assertEqual(re.sub("<[^>]*>", "", html), " ".join(words))
                self.assertEqual(html.count("<br>"), 1)

    def test_text_that_recognition_repeats_is_dropped_on_a_tilted_scan(self):
        import ocr
        own = self.lines(show(100, 400, -2, "Recognized before"))
        self.assertEqual(ocr.drop_covered([dict(own[0], ocr=True, turn=0)], own), [])

    def test_a_turned_page_measures_the_angle_as_it_is_shown(self):
        # /Rotate 90 turns text drawn upwards level, and level text sideways.
        level, sideways = self.lines(show(200, 200, 90, "Level when shown") + show(300, 300, 0, "Sideways"), rotate=90)
        self.assertEqual(self.texts([level, sideways]), ["Level when shown", "Sideways"])
        self.assertEqual((level["dir"], sideways["dir"]), (0, 1))

    def test_a_row_goes_on_after_a_raised_mark(self):
        def row(*pieces):
            out, x = "", 50.0
            for text, size, rise, gap in pieces:
                x += gap
                out += f"BT /F {size} Tf 1 0 0 1 {x:.2f} {700 + rise} Tm ({text}) Tj ET\n"
                x += self.lines(f"BT /F {size} Tf 1 0 0 1 50 700 Tm ({text}) Tj ET\n")[0]["segs"][0]["w"]
            return out
        for gap, wanted in ((4, "Area is r2 times pi"), (0.4, "Area is r2times pi")):
            with self.subTest(gap=gap):
                lines = self.lines(row(("Area is r", 12, 0, 0), ("2", 7, 5, 0), ("times pi", 12, 0, gap)))
                html = "".join(map(markup.line_html, lines))
                self.assertEqual(html.count("<br>"), 1, html)
                self.assertEqual(re.sub("<[^>]*>", "", html), wanted)

    def test_columns_and_rows_are_not_joined(self):
        stream = show(50, 700, 0, "Left column") + show(150, 700, 0, "Right column") + show(50, 685, 0, "Next row")
        html = "".join(map(markup.line_html, self.lines(stream)))
        self.assertNotIn("columnRight", html.replace("</span>", ""))
        self.assertIn("Next row", self.texts(self.lines(stream)))

    def test_slanted_lines_are_marked_for_the_overlay(self):
        lines = self.lines(show(100, 100, 52, "DRAFT COPY", size=90) + show(50, 700, 0, "Body text"))
        self.assertEqual(self.texts(lines), ["DRAFT COPY", "Body text"])
        mark, body = map(markup.line_html, lines)
        self.assertIn('class="t turned"', mark)
        self.assertIn("transform:rotate(-52deg)", mark)
        self.assertNotIn("turned", body)

    def test_a_watermark_does_not_hide_recognized_text(self):
        import ocr
        mark = self.lines(show(100, 100, 52, "DRAFT COPY", size=90))
        read = [dict(x=250, y=300, h=12, dir=0, segs=[dict(t="Recognized", w=80, gap=0, sp=False)])]
        self.assertEqual(ocr.drop_covered(read, mark), read)


if __name__ == "__main__":
    unittest.main()
