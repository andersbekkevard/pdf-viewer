from __future__ import annotations

import http.server
import pathlib
import socket
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import sources
from sources import SourceError, download, filename_for


PDF_BYTES = b"%PDF-1.4\n%fake test document\n%%EOF\n"


def make_handler(routes, requests=None):
    """A handler serving `routes`: path -> (status, headers, body). Unknown paths get 404."""

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            status, headers, body = routes.get(self.path, (404, {}, b"not found"))
            if requests is not None:
                requests.append(dict(self.headers))
            tag = headers.get("ETag")
            modified = headers.get("Last-Modified")
            if status == 200 and ((tag and self.headers.get("If-None-Match") == tag)
                    or (not self.headers.get("If-None-Match") and modified
                        and self.headers.get("If-Modified-Since") == modified)):
                status, body = 304, b""
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):  # keep test output quiet
            pass

    return Handler


def answer_once(test, response: bytes) -> str:
    """The address of a server that sends exactly these bytes and hangs up."""
    listener = socket.create_server(("127.0.0.1", 0))

    def serve():
        with listener, listener.accept()[0] as connection:
            connection.recv(65536)
            connection.sendall(response)

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    test.addCleanup(thread.join, 5)
    return f"http://127.0.0.1:{listener.getsockname()[1]}/report.pdf"


class FilenameForTest(unittest.TestCase):
    def test_content_disposition_plain_filename_is_used(self):
        name = filename_for("https://example.com/download?id=7",
                            'attachment; filename="a b.pdf"')
        self.assertEqual(name, "a b.pdf")

    def test_content_disposition_rfc5987_filename_star_is_decoded(self):
        name = filename_for("https://example.com/download",
                            "attachment; filename*=UTF-8''na%C3%AFve.pdf")
        self.assertEqual(name, "naïve.pdf")

    def test_falls_back_to_percent_decoded_last_path_segment(self):
        self.assertEqual(filename_for("https://example.com/docs/My%20Doc.pdf"), "My Doc.pdf")
        self.assertEqual(filename_for("https://example.com/docs/My%20Doc.pdf", "inline"), "My Doc.pdf")

    def test_appends_pdf_extension_when_missing(self):
        self.assertEqual(filename_for("https://example.com/files/report"), "report.pdf")
        self.assertEqual(filename_for("https://example.com/files/REPORT.PDF"), "REPORT.PDF")

    def test_empty_path_becomes_document_pdf(self):
        self.assertEqual(filename_for("https://example.com/"), "document.pdf")
        self.assertEqual(filename_for("https://example.com"), "document.pdf")

    def test_path_separators_and_control_characters_become_underscores(self):
        self.assertEqual(filename_for("https://example.com/a%2Fb%01c.pdf"), "a_b_c.pdf")
        self.assertEqual(filename_for("https://example.com/x",
                                      'attachment; filename="a\\b.pdf"'), "a_b.pdf")

    def test_leading_dots_are_removed(self):
        self.assertEqual(filename_for("https://example.com/..hidden.pdf"), "hidden.pdf")

    def test_name_length_is_capped_at_200_characters(self):
        name = filename_for("https://example.com/" + ("a" * 300) + ".pdf")
        self.assertLessEqual(len(name), 200)

    def test_a_long_name_in_another_script_can_be_stored(self):
        for sign in ("章", "å", "😀"):
            with self.subTest(sign), tempfile.TemporaryDirectory() as temp:
                name = sources.save(PDF_BYTES, "https://example.com/" + sign * 190 + ".pdf", "", pathlib.Path(temp))
                self.assertRegex(name, f"^{sign}{{60,}}[.]pdf$")

    def test_capped_name_keeps_the_pdf_extension(self):
        name = filename_for("https://example.com/" + ("a" * 300) + ".pdf")
        self.assertTrue(name.endswith(".pdf"), name[-20:])


class DownloadTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = pathlib.Path(self.temp.name)
        self.target = self.base / "pdfs"
        self.target.mkdir()
        self.routes = {
            "/report.pdf": (200, {"Content-Type": "application/pdf",
                                  "Content-Disposition": 'attachment; filename="Report 2026.pdf"'},
                            PDF_BYTES),
            "/signin": (200, {"Content-Type": "text/html"}, b"<html>sign in</html>"),
        }
        self.server = self.start_server(self.routes)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)
        self.temp.cleanup()

    def start_server(self, routes):
        self.requests = []
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(routes, self.requests))
        # A short poll interval keeps shutdown() from waiting out the 0.5 s default.
        self.thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()
        self.port = server.server_address[1]
        return server

    def url(self, path):
        return f"http://127.0.0.1:{self.port}{path}"

    def test_pdf_body_is_saved_under_content_disposition_name(self):
        name = download(self.url("/report.pdf"), self.target)
        self.assertEqual(name, "Report 2026.pdf")
        self.assertEqual((self.target / name).read_bytes(), PDF_BYTES)
        self.assertEqual(sorted(path.name for path in self.target.iterdir()), ["Report 2026.pdf"])

    def test_reopen_fetches_changed_bytes_and_keeps_identical_revision(self):
        name = download(self.url("/report.pdf"), self.target)
        path = self.target / name
        stamp = path.stat().st_mtime_ns
        download(self.url("/report.pdf"), self.target)
        self.assertEqual(path.stat().st_mtime_ns, stamp)
        self.routes["/report.pdf"] = (200, {"Content-Disposition": 'inline; filename="changed.pdf"'}, PDF_BYTES + b"new")
        self.assertEqual(download(self.url("/report.pdf"), self.target), name)
        self.assertEqual(path.read_bytes(), PDF_BYTES + b"new")
        self.routes["/report.pdf"] = (200, {}, b"<html>sign in</html>")
        with self.assertRaises(SourceError):
            download(self.url("/report.pdf"), self.target)
        self.assertEqual(path.read_bytes(), PDF_BYTES + b"new")

    def test_conditional_etag_reuses_304_and_fetches_a_changed_revision(self):
        path = "/report.pdf"
        self.routes[path] = (200, {"ETag": '"v1"', "Last-Modified": "Wed, 21 Oct 2015 07:28:00 GMT"}, PDF_BYTES)
        name = download(self.url(path), self.target)
        pdf = self.target / name
        stamp = pdf.stat().st_mtime_ns
        self.assertEqual(download(self.url(path), self.target), name)
        self.assertEqual(self.requests[-1]["If-None-Match"], '"v1"')
        self.assertIn("If-Modified-Since", self.requests[-1])
        self.assertEqual(pdf.stat().st_mtime_ns, stamp)
        self.routes[path] = (200, {"ETag": '"v2"'}, PDF_BYTES + b"changed")
        download(self.url(path), self.target)
        self.assertEqual(pdf.read_bytes(), PDF_BYTES + b"changed")
        download(self.url(path), self.target)
        self.assertEqual(self.requests[-1]["If-None-Match"], '"v2"')

    def test_last_modified_fallback_and_missing_source(self):
        path = "/report.pdf"
        self.routes[path] = (200, {"Last-Modified": "Wed, 21 Oct 2015 07:28:00 GMT"}, PDF_BYTES)
        name = download(self.url(path), self.target)
        stamp = (self.target / name).stat().st_mtime_ns
        download(self.url(path), self.target)
        self.assertNotIn("If-None-Match", self.requests[-1])
        self.assertIn("If-Modified-Since", self.requests[-1])
        self.assertEqual((self.target / name).stat().st_mtime_ns, stamp)
        (self.target / name).unlink()
        download(self.url(path), self.target)
        self.assertNotIn("If-Modified-Since", self.requests[-1])
        self.assertEqual((self.target / name).read_bytes(), PDF_BYTES)

    def test_validators_are_scoped_to_exact_url_and_fetch_context(self):
        self.routes["/report.pdf"] = (200, {"ETag": '"v1"'}, PDF_BYTES)
        download(self.url("/report.pdf"), self.target)
        self.assertEqual(sources.conditional_headers(self.target, self.url("/report.pdf"), "browser"), {})
        self.routes["/report.pdf?new-signature"] = (200, {}, PDF_BYTES)
        download(self.url("/report.pdf?new-signature"), self.target)
        self.assertNotIn("If-None-Match", self.requests[-1])
        self.assertEqual(sources.conditional_headers(self.target, self.url("/report.pdf?new-signature")), {})

    def test_html_body_raises_and_leaves_no_file_behind(self):
        with self.assertRaises(SourceError):
            download(self.url("/signin"), self.target)
        self.assertEqual(list(self.target.iterdir()), [])

    def test_bytes_before_the_header_are_allowed_but_a_page_that_mentions_it_is_not_enough(self):
        self.assertTrue(sources.is_pdf(b"\xef\xbb\xbf\r\n%PDF-1.7"))
        self.assertFalse(sources.is_pdf(b" " * 1024 + b"%PDF-1.7"))
        self.assertTrue(sources.never_pdf(b"\n <!doctype html>"))
        self.assertTrue(sources.never_pdf(b"x" * 1024))
        self.assertFalse(sources.never_pdf(b"\r\n"))   # the rest may still come

    def test_not_found_raises_source_error_and_leaves_no_file_behind(self):
        with self.assertRaises(SourceError):
            download(self.url("/missing.pdf"), self.target)
        self.assertEqual(list(self.target.iterdir()), [])

    def test_a_download_cut_off_midway_never_replaces_the_stored_pdf(self):
        url = answer_once(self, b'HTTP/1.1 200 OK\r\nETag: "v2"\r\nContent-Length: 200000\r\n\r\n' + PDF_BYTES * 100)
        stored = self.target / "report.pdf"
        stored.write_bytes(PDF_BYTES)
        with self.assertRaises(SourceError):
            download(url, self.target)
        self.assertEqual(stored.read_bytes(), PDF_BYTES)
        self.assertEqual([path.name for path in self.target.iterdir()], ["report.pdf"])
        self.assertEqual(sources.conditional_headers(self.target, url), {})

    def test_a_broken_answer_and_an_impossible_address_are_failed_downloads(self):
        for name, url in {
            "cut off in a chunk": answer_once(self, b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nfff\r\n" + PDF_BYTES),
            "no HTTP": answer_once(self, b"hello\r\n\r\n"),
            "a space": self.url("/My File.pdf"),
        }.items():
            with self.subTest(name), self.assertRaises(SourceError):
                download(url, self.target)
        self.assertEqual(list(self.target.iterdir()), [])

    def test_a_file_name_sent_as_plain_utf8_or_latin1_is_read(self):
        for encoding in ("utf-8", "latin-1"):
            with self.subTest(encoding):
                url = answer_once(self, b'HTTP/1.1 200 OK\r\nContent-Disposition: attachment; filename="'
                                  + "blåbær.pdf".encode(encoding) + b'"\r\n\r\n' + PDF_BYTES)
                self.assertEqual(download(url, self.base / encoding / "_source"), "blåbær.pdf")

    def test_non_http_url_raises_without_making_a_request(self):
        with mock.patch.object(sources.urllib.request, "urlopen") as urlopen:
            with self.assertRaises(SourceError):
                download("file:///etc/hosts", self.target)
        urlopen.assert_not_called()
        self.assertFalse(self.target.joinpath(".download").exists())

    def test_body_over_the_size_cap_raises_and_leaves_no_file_behind(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)
        self.start_server({"/big.pdf": (200, {}, PDF_BYTES * 4)})
        with mock.patch.object(sources, "MAX_BYTES", 16):
            with self.assertRaises(SourceError):
                download(self.url("/big.pdf"), self.target)
        self.assertEqual(list(self.target.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
