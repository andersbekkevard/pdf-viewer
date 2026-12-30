"""Browser opens: a sign-in-gated URL goes from the link straight to the reader.

The tab's `/view-raw` request (`main._view_url`) runs in a worker thread as
FastAPI runs it, and a fake extension claims the open through
`POST /extension/open` and answers through `PUT /extension/open/<id>`, the way
extension/background.js does, so no browser is needed.
"""
from __future__ import annotations

import asyncio
import http.server
import json
import pathlib
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from starlette.requests import Request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import main
import sources
from catalog import CacheCatalog, url_hash

SOURCE = "https://gated.test/course/notes.pdf"
FALLBACK = SOURCE + "?_pdfvw=passthrough"
BASE = "http://localhost:7435"
PDF = b"%PDF-1.4 browser bytes"
DISPOSITION = 'inline; filename="Week 3 Notes.pdf"'


def upload(body: bytes = b"", headers: dict[str, str] | None = None) -> Request:
    sent = False

    async def receive():
        nonlocal sent
        if sent:
            return {"type": "http.disconnect"}
        sent = True
        return {"type": "http.request", "body": body, "more_body": False}

    raw = [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()]
    return Request({"type": "http", "method": "PUT", "headers": raw}, receive)


class BrowserOpenTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.catalog = CacheCatalog(self.root)
        self.hash = url_hash(SOURCE)
        patches = [
            patch.object(main, "catalog", self.catalog),
            patch.object(main, "CACHE_DIR", self.root),
            patch.object(main, "_loop", asyncio.get_running_loop()),
            patch.object(main, "_OPEN_CLAIM_GRACE_SEC", 0.3),
            patch.object(main, "_OPEN_HOLD_SEC", 0.6),
            patch.object(main, "_OPEN_CLAIM_WAIT_SEC", 0.5),
            patch.object(main, "_extension_open_seen", time.monotonic()),
            # A fallback must not leave a relay asking a missing extension.
            patch.object(main, "_request_relay"),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.relay = main._request_relay
        main._opens.clear()
        main._open_results.clear()

    async def asyncTearDown(self):
        main._opens.clear()
        main._open_results.clear()
        self.tmp.cleanup()

    def tab(self, url: str = SOURCE):
        """The tab's held navigation, as FastAPI runs a sync route."""
        return asyncio.create_task(asyncio.to_thread(
            main._view_url, url, base_url=BASE))

    async def claim(self, url: str = SOURCE) -> dict:
        return await asyncio.to_thread(main.extension_open, main.ExtensionOpenRequest(url=url))

    async def answer(self, claim: dict, body: bytes = PDF, headers: dict | None = None,
                     *, offset: int = 0, done: int = 1) -> dict:
        response = await main.extension_open_put(claim["id"], upload(body, headers or {
            "X-Source-Content-Disposition": DISPOSITION}), offset=offset, done=done)
        return response if isinstance(response, dict) else json.loads(response.body)

    def gated_hosts(self) -> list[str]:
        return main._gated_hosts()

    def assert_nothing_stored(self):
        self.assertFalse((self.root / self.hash / "_source").exists())
        self.assertIsNone(self.catalog.manifests().get(self.hash))

    async def test_unknown_host_downloads_first_then_takes_the_browser_bytes(self):
        with patch.object(sources, "download", side_effect=sources.SourceError("sign-in page")) as download:
            claim = asyncio.create_task(self.claim())    # the extension asks at once
            tab = self.tab()
            got = await asyncio.wait_for(claim, 3)
            self.assertTrue(got["fetch"])
            self.assertEqual(await self.answer(got), {"accepted": True})
            response = await asyncio.wait_for(tab, 3)
        download.assert_called_once()
        self.assertEqual(response.status_code, 307)
        self.assertEqual(response.headers["location"], f"/r/{self.hash}/")
        self.assertTrue((self.root / self.hash / "_source" / "Week 3 Notes.pdf").is_file())
        self.assertEqual(self.catalog.manifests()[self.hash]["name"], "Week 3 Notes")
        self.assertEqual(self.gated_hosts(), ["gated.test"])
        self.relay.assert_not_called()

    async def test_an_address_with_a_space_goes_to_the_browser_and_can_be_opened_again(self):
        with patch.object(main, "_extension_open_seen", 0.0):  # no extension
            for _ in range(2):
                response = await asyncio.wait_for(self.tab("http://127.0.0.1:9/My File.pdf"), 3)
                self.assertEqual(response.headers["location"], "http://127.0.0.1:9/My%20File.pdf?_pdfvw=passthrough")
        self.assertEqual(main._opens, {})

    async def test_the_daemons_own_marker_is_not_sent_to_the_site(self):
        asked = []

        class Site(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                asked.append(self.path)
                self.send_error(403)

            def log_message(self, *args):
                pass
        server = http.server.HTTPServer(("127.0.0.1", 0), Site)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.handle_request, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_port}/a.pdf?sig=1&_pdfvw=passthrough"
        with patch.object(main, "_extension_open_seen", 0.0):
            await asyncio.wait_for(self.tab(url), 3)
        self.assertEqual(asked, ["/a.pdf?sig=1"])

    async def test_a_library_that_cannot_be_written_leaves_the_pdf_to_the_browser(self):
        # What a full disk does to the entry, once the PDF itself has been stored.
        (self.root / self.hash / "entry.json.tmp").mkdir(parents=True)
        with patch.object(sources, "download", return_value="notes.pdf"), patch.object(main, "_extension_open_seen", 0.0):
            for _ in range(2):
                response = await asyncio.wait_for(self.tab(), 5)
                self.assertEqual(response.headers["location"], FALLBACK)
        self.assertEqual(main._opens, {})

    async def test_an_address_no_parser_can_read_is_refused(self):
        bad = "http://[x/a.pdf"
        raw = Request({"type": "http", "method": "GET", "headers": [], "query_string": bad.encode()})
        for name, visit in {"view": lambda: main.view(None, bad), "view-raw": lambda: main.view_raw(raw)}.items():
            with self.subTest(name), self.assertRaises(HTTPException) as refused:
                visit()
            self.assertEqual(refused.exception.status_code, 400)

    async def test_known_gated_host_skips_the_cookieless_download(self):
        main._remember_gated_host(SOURCE)
        with patch.object(sources, "download", side_effect=AssertionError("no download")):
            tab = self.tab()
            got = await asyncio.wait_for(self.claim(), 3)
            await self.answer(got)
            response = await asyncio.wait_for(tab, 3)
        self.assertEqual(response.headers["location"], f"/r/{self.hash}/")

    async def test_sign_in_page_sends_the_tab_to_the_original_url(self):
        main._remember_gated_host(SOURCE)
        tab = self.tab()
        got = await asyncio.wait_for(self.claim(), 3)
        await self.answer(got, b"", {"X-Fetch-Error": "got text/html, not a PDF (signed out?)"})
        response = await asyncio.wait_for(tab, 3)
        self.assertEqual(response.status_code, 307)
        self.assertEqual(response.headers["location"], FALLBACK)
        self.assert_nothing_stored()
        self.relay.assert_not_called()

    async def test_an_address_that_no_longer_works_opens_the_stored_copy(self):
        main._remember_gated_host(SOURCE)
        for error, stored, target in [
                ("HTTP 403", False, FALLBACK), ("HTTP 403", True, f"/r/{self.hash}/"),
                ("HTTP 404", True, f"/r/{self.hash}/"), ("HTTP 503", True, f"/r/{self.hash}/"),
                # The site's own sign-in still shows.
                ("HTTP 401", True, FALLBACK), ("got text/html, not a PDF (signed out?)", True, FALLBACK)]:
            with self.subTest(error=error, stored=stored):
                if stored:
                    sources.save(PDF, SOURCE, "", self.root / self.hash / "_source")
                    self.catalog.register(self.hash, SOURCE, "notes")
                main._opens.clear()
                main._open_results.clear()
                tab = self.tab()
                got = await asyncio.wait_for(self.claim(), 3)
                await self.answer(got, b"", {"X-Fetch-Error": error})
                response = await asyncio.wait_for(tab, 3)
                self.assertEqual(response.headers["location"], target)

    async def test_an_error_about_another_query_shows_the_sites_answer(self):
        main._remember_gated_host(SOURCE)
        sources.save(PDF, SOURCE, "", self.root / self.hash / "_source")
        self.catalog.register(self.hash, SOURCE + "?d=1", "notes")
        for query, target in (("?d=1", f"/r/{self.hash}/"), ("?d=2", SOURCE + "?d=2&_pdfvw=passthrough")):
            tab = self.tab(SOURCE + query)
            got = await asyncio.wait_for(self.claim(SOURCE + query), 3)
            await self.answer(got, b"", {"X-Fetch-Error": "HTTP 404"})
            response = await asyncio.wait_for(tab, 3)
            self.assertEqual(response.headers["location"], target)

    async def test_non_pdf_upload_is_not_stored(self):
        main._remember_gated_host(SOURCE)
        tab = self.tab()
        got = await asyncio.wait_for(self.claim(), 3)
        await self.answer(got, b"<!doctype html>sign in")
        response = await asyncio.wait_for(tab, 3)
        self.assertEqual(response.headers["location"], FALLBACK)
        self.assert_nothing_stored()

    async def test_unclaimed_open_falls_back_to_the_viewer_and_the_relay(self):
        main._remember_gated_host(SOURCE)
        start = time.monotonic()
        response = await asyncio.wait_for(self.tab(), 3)
        self.assertEqual(response.headers["location"], FALLBACK)
        self.assertGreaterEqual(time.monotonic() - start, 0.25)   # waited for a claim
        self.relay.assert_called_once_with(self.hash, FALLBACK, SOURCE, BASE)

    async def test_without_a_listening_extension_the_fallback_is_immediate(self):
        main._remember_gated_host(SOURCE)
        with patch.object(main, "_extension_open_seen", 0.0):
            start = time.monotonic()
            response = await asyncio.wait_for(self.tab(), 3)
        self.assertLess(time.monotonic() - start, 0.2)
        self.assertEqual(response.headers["location"], FALLBACK)
        self.relay.assert_called_once()

    async def test_slow_transfer_gets_the_holding_page_which_learns_the_target(self):
        main._remember_gated_host(SOURCE)
        tab = self.tab()
        got = await asyncio.wait_for(self.claim(), 3)
        response = await asyncio.wait_for(tab, 3)
        self.assertEqual(response.status_code, 200)
        page = response.body.decode()
        self.assertIn(f"const id = {got['id']};", page)
        self.assertIn(json.dumps(FALLBACK), page)
        self.assertEqual(main.extension_open_status(got["id"], wait=0.0), {"state": "claimed"})
        waiter = asyncio.create_task(asyncio.to_thread(main.extension_open_status, got["id"], 3.0))
        await asyncio.sleep(0.05)
        await self.answer(got)
        self.assertEqual(await asyncio.wait_for(waiter, 3), {"state": "done", "target": f"/r/{self.hash}/"})

    async def test_daemon_download_succeeds_and_the_claim_is_declined(self):
        def download(url, target_dir):
            target_dir.mkdir(parents=True)
            (target_dir / "notes.pdf").write_bytes(PDF)
            return "notes.pdf"
        with patch.object(sources, "download", side_effect=download):
            claim = asyncio.create_task(self.claim())
            response = await asyncio.wait_for(self.tab(), 3)
            self.assertEqual(await asyncio.wait_for(claim, 3), {"fetch": False})
        self.assertEqual(response.headers["location"], f"/r/{self.hash}/")
        self.assertEqual(self.gated_hosts(), [])

    async def test_claim_for_a_stored_source_without_an_open_gives_up(self):
        source_dir = self.root / self.hash / "_source"
        source_dir.mkdir(parents=True)
        (source_dir / "notes.pdf").write_bytes(PDF)
        start = time.monotonic()
        self.assertEqual(await self.claim(), {"fetch": False})
        self.assertLess(time.monotonic() - start, 0.8)

    async def test_gated_reopen_replaces_old_bytes_even_with_a_new_filename(self):
        source_dir = self.root / self.hash / "_source"
        source_dir.mkdir(parents=True)
        old = source_dir / "old.pdf"
        old.write_bytes(PDF)
        main._remember_gated_host(SOURCE)
        tab = self.tab()
        claim = await self.claim()
        self.assertTrue(claim["fetch"])
        await self.answer(claim, PDF + b" updated")
        response = await tab
        self.assertEqual(response.headers["location"], f"/r/{self.hash}/")
        self.assertEqual(old.read_bytes(), PDF + b" updated")
        self.assertEqual(list(source_dir.glob("*.pdf")), [old])

    async def test_browser_conditional_304_keeps_the_stored_source(self):
        source_dir = self.root / self.hash / "_source"
        source_dir.mkdir(parents=True)
        pdf = source_dir / "old.pdf"
        pdf.write_bytes(PDF)
        stamp = pdf.stat().st_mtime_ns
        sources.remember_validators(source_dir, SOURCE, pdf.name, '"v1"', scope="browser")
        main._remember_gated_host(SOURCE)
        tab = self.tab()
        claim = await self.claim()
        self.assertEqual(claim["headers"], {"If-None-Match": '"v1"'})
        self.assertEqual(await self.answer(claim, b"", {"X-Source-Not-Modified": "1"}), {"accepted": True})
        self.assertEqual((await tab).headers["location"], f"/r/{self.hash}/")
        self.assertEqual(pdf.read_bytes(), PDF)
        self.assertEqual(pdf.stat().st_mtime_ns, stamp)

    async def test_browser_304_without_a_valid_cached_source_is_rejected(self):
        main._remember_gated_host(SOURCE)
        tab = self.tab()
        claim = await self.claim()
        self.assertEqual(await self.answer(claim, b"", {"X-Source-Not-Modified": "1"}), {"accepted": False})
        self.assertEqual((await tab).headers["location"], FALLBACK)

    async def test_browser_response_saves_validators_for_the_next_open(self):
        main._remember_gated_host(SOURCE)
        tab = self.tab()
        claim = await self.claim()
        await self.answer(claim, PDF, {"X-Source-ETag": '"v2"'})
        await tab
        self.assertEqual(sources.conditional_headers(self.root / self.hash / "_source", SOURCE, "browser"),
                         {"If-None-Match": '"v2"'})

    async def test_claim_without_an_open_gives_up(self):
        self.assertEqual(await self.claim(), {"fetch": False})

    async def test_only_one_claim_and_one_answer_count(self):
        main._remember_gated_host(SOURCE)
        tab = self.tab()
        first = await asyncio.wait_for(self.claim(), 3)
        second = await asyncio.wait_for(self.claim(SOURCE + "?sig=other"), 3)
        self.assertTrue(first["fetch"])
        self.assertEqual(second, {"fetch": False})
        await self.answer(first)
        self.assertEqual(await self.answer(first), {"accepted": False})
        response = await asyncio.wait_for(tab, 3)
        self.assertEqual(response.headers["location"], f"/r/{self.hash}/")

    async def test_upload_for_an_unknown_open_is_rejected(self):
        self.assertEqual(await self.answer({"id": 12345}), {"accepted": False})
        self.assert_nothing_stored()

    async def test_a_second_tab_joins_the_open(self):
        main._remember_gated_host(SOURCE)
        tab = self.tab()
        got = await asyncio.wait_for(self.claim(), 3)
        other = self.tab()
        await asyncio.sleep(0.05)
        await self.answer(got)
        for response in await asyncio.wait_for(asyncio.gather(tab, other), 3):
            self.assertEqual(response.headers["location"], f"/r/{self.hash}/")

    async def test_when_a_shared_open_fails_each_tab_goes_to_its_own_address(self):
        main._remember_gated_host(SOURCE)
        expired, fresh = SOURCE + "?sig=old", SOURCE + "?sig=new"
        tab = self.tab(expired)
        got = await asyncio.wait_for(self.claim(expired), 3)
        other = self.tab(fresh)
        await asyncio.sleep(0.05)
        await self.answer(got, b"", {"X-Fetch-Error": "HTTP 401"})
        for each, url in ((tab, expired), (other, fresh)):
            response = await asyncio.wait_for(each, 3)
            self.assertEqual(response.headers["location"], url + "&_pdfvw=passthrough")

    async def test_claimed_open_without_upload_expires_to_the_original_url(self):
        main._remember_gated_host(SOURCE)
        with patch.object(main, "_OPEN_STALL_SEC", 0.2), patch.object(main, "_OPEN_HOLD_SEC", 2.0):
            tab = self.tab()
            await asyncio.wait_for(self.claim(), 3)
            response = await asyncio.wait_for(tab, 3)
        self.assertEqual(response.headers["location"], FALLBACK)

    async def test_upload_in_pieces_keeps_a_slow_transfer_alive(self):
        main._remember_gated_host(SOURCE)
        body = PDF + bytes(range(256)) * 40
        pieces = [body[i:i + 1000] for i in range(0, len(body), 1000)]
        with patch.object(main, "_OPEN_STALL_SEC", 0.3), patch.object(main, "_OPEN_HOLD_SEC", 3.0):
            tab = self.tab()
            got = await asyncio.wait_for(self.claim(), 3)
            offset = 0
            for n, piece in enumerate(pieces):
                await asyncio.sleep(0.1)   # slower in total than the stall bound
                last = int(n == len(pieces) - 1)
                self.assertEqual(await self.answer(got, piece, offset=offset, done=last), {"accepted": True})
                offset += len(piece)
            response = await asyncio.wait_for(tab, 3)
        self.assertEqual(response.headers["location"], f"/r/{self.hash}/")
        self.assertEqual((self.root / self.hash / "_source" / "Week 3 Notes.pdf").read_bytes(), body)
        self.assertEqual([p.name for p in (self.root / self.hash / "_source").iterdir()], ["Week 3 Notes.pdf"])

    async def test_a_gap_in_the_pieces_fails_the_open_and_leaves_nothing(self):
        main._remember_gated_host(SOURCE)
        tab = self.tab()
        got = await asyncio.wait_for(self.claim(), 3)
        await self.answer(got, PDF, done=0)
        self.assertEqual(await self.answer(got, b"more", offset=len(PDF) + 10), {"accepted": False})
        response = await asyncio.wait_for(tab, 3)
        self.assertEqual(response.headers["location"], FALLBACK)
        self.assertFalse((self.root / self.hash).exists())

    async def test_a_non_pdf_first_piece_fails_at_once(self):
        main._remember_gated_host(SOURCE)
        tab = self.tab()
        got = await asyncio.wait_for(self.claim(), 3)
        self.assertEqual(await self.answer(got, b"<!doctype html>", done=0), {"accepted": False})
        response = await asyncio.wait_for(tab, 3)
        self.assertEqual(response.headers["location"], FALLBACK)
        self.assertFalse((self.root / self.hash).exists())

    async def test_a_full_list_of_gated_hosts_drops_the_oldest(self):
        with patch.object(main, "_GATED_HOSTS_MAX", 3):
            for host in "mzbaq":
                main._remember_gated_host(f"https://{host}.test/notes.pdf")
        self.assertEqual(self.gated_hosts(), ["b.test", "a.test", "q.test"])

    async def test_gated_hosts_survive_a_corrupt_file(self):
        (self.root / main._GATED_HOSTS_FILE).write_text("not json")
        self.assertEqual(self.gated_hosts(), [])
        main._remember_gated_host(SOURCE)
        self.assertEqual(self.gated_hosts(), ["gated.test"])


if __name__ == "__main__":
    unittest.main()
