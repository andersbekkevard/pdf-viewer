"""A PDF whose address or file name ends in .PDF opens like any other."""
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import sources  # noqa: E402
from catalog import CacheCatalog, url_hash  # noqa: E402

URL = "https://example.org/reports/ANNUAL.PDF"


class UppercasePdfTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name)
        self.catalog = CacheCatalog(self.root)
        self.hash = url_hash(URL)
        self.source = self.root / self.hash / "_source"

    def test_the_stored_file_is_found_again(self):
        name = sources.save(b"%PDF-1.4 first", URL, "", self.source)
        self.catalog.register(self.hash, URL, pathlib.PurePath(name).stem)
        self.assertIsNotNone(self.catalog.source_pdf(self.hash))
        self.assertEqual(self.catalog.entry_name(self.hash), "ANNUAL")

    def test_a_new_revision_replaces_the_stored_one(self):
        sources.save(b"%PDF-1.4 first", URL, "", self.source)
        sources.save(b"%PDF-1.4 second", URL, 'attachment; filename="Annual.Pdf"', self.source)
        self.assertEqual([p.read_bytes() for p in self.source.iterdir()], [b"%PDF-1.4 second"])


if __name__ == "__main__":
    unittest.main()
