"""The opening benchmark must never credit a preview, retry or missing result."""
import json
from pathlib import Path
import tempfile
import unittest

from score_arxiv import score


class TestScoreArxiv(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def batch(self, number, paper, ms, change=None):
        entry = dict(paper=paper, page=1, plain=True)
        info = dict(delays=None, count=1, fixtures=[], browser="test", viewport={"width": 1352},
                    installed=[dict(name=n, version="test", files=True) for n in ("Anders PDF Viewer", "Anders Vimium")],
                    daemon=dict(cache_dir=str(number), native_text=True, engine="reader", status="ok"))
        times = dict(controls=10, landingText=25, reading=65, sharp=ms - 1, raster=ms - 1,
                     painted=ms, press=ms + 2, scrolled=ms + 12)
        row = dict(**entry, index=0, live=True, empty=True, start=500, bytes=100, sha="a" * 64,
                   io=[dict(type="navigation", status=200, mime="application/pdf", length=100)],
                   obs=dict(nav=dict(transferSize=300), at=True, match=True, active="visible",
                            pages=5, natural=[1632, 2112], lines=10, dt=500, times=times,
                            wall=dict(painted=500 + ms)),
                   selection=dict(count=9), after=dict(alive=True, pixels=True, selection=True, top=0, lines=10),
                   reading=65, paint=ms, observed=ms + 1, responsive=ms + 16, stored=ms + 20, full=ms + 200)
        if change:
            change(info, row)
        plan, result = (self.root / f"{number}.{suffix}" for suffix in ("json", "jsonl"))
        plan.write_text(json.dumps([entry]))
        result.write_text(json.dumps({"meta": info}) + "\n" + json.dumps(row) + "\n")
        return plan, result

    def test_percentiles_include_a_miss_at_exactly_one_second(self):
        report = score([self.batch(1, "1411.1234", 200), self.batch(2, "2602.01234", 1000)])
        self.assertEqual(report["timings_ms"]["paint"], dict(p50=600, p95=960, slowest=1000, under_1s=1))
        self.assertEqual(report["misses_ms"], {"2602.01234": 1000})

    def test_failures_are_retained_without_inventing_a_duration(self):
        batch = self.batch(1, "1411.1234", 200, lambda _, r: r.update(failure="lost selection"))
        report = score([batch])
        self.assertEqual((report["selected"], report["completed"]), (1, 0))
        self.assertEqual(report["failures"], [dict(paper="1411.1234", failure="lost selection")])
        self.assertFalse(report["timings_ms"])

    def test_rejects_duplicate_revision_and_cache_reuse(self):
        first = self.batch(1, "1411.1234", 200)
        with self.assertRaisesRegex(ValueError, "repeat visit"):
            score([first, self.batch(2, "1411.1234v1", 120)])
        reused = self.batch(3, "1411.5555", 180, lambda m, _: m["daemon"].update(cache_dir="1"))
        with self.assertRaisesRegex(ValueError, "reused"):
            score([first, reused])

    def test_cannot_pool_two_releases(self):
        first = self.batch(1, "1411.1234", 200)
        other = self.batch(2, "2201.00321", 210, lambda m, _: m["installed"][0].update(version="other"))
        with self.assertRaisesRegex(ValueError, "mixed versions"):
            score([first, other])

    def test_refuses_an_invalid_measurement(self):
        for reason, change in [
            ("preview", lambda _, r: r.update(paint=r["reading"])),
            ("missing viewer", lambda m, _: m.update(installed=m["installed"][1:])),
            ("missing Vimium", lambda m, _: m.update(installed=m["installed"][:1])),
            ("disabled files", lambda m, _: m["installed"][0].update(files=False)),
            ("reader unavailable", lambda m, _: m["daemon"].update(status="offline")),
            ("source completed out of order", lambda _, r: r.update(stored=r["full"] + 1)),
            ("suspended clock", lambda _, r: r["obs"]["wall"].update(painted=5500)),
            ("premature observation", lambda _, r: r.update(observed=3)),
            ("warm", lambda _, r: r.update(empty=False)),
            ("replay", lambda m, _: m.update(delays={"mbps": 100})),
            ("truncated response", lambda _, r: r.update(bytes=99)),
            ("lost selection", lambda _, r: r["after"].update(selection=False)),
            ("missing page", lambda _, r: r["obs"].update(at=False)),
            ("missing sample", lambda m, _: m.update(count=2)),
            ("wrong target", lambda _, r: r.update(page=4)),
        ]:
            with self.subTest(reason=reason), self.assertRaises(ValueError):
                score([self.batch(1, "1411.1234", 200, change)])
