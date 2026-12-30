"""Only pages on this machine's own names are the daemon's origin.

A site can point its own name at 127.0.0.1 (DNS rebinding). Its pages would
then be same-origin with the daemon and could read every answer."""
import json
import pathlib
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import main
import opens


async def answer(host: str, path: str, query: str = "", method: str = "GET", body: bytes = b"",
                 **headers: str) -> tuple[int, bytes]:
    sent = []

    async def receive():
        return {"type": "http.request", "body": body, "more_body": False}

    async def send(message):
        sent.append(message)
    await main.app({"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
                    "scheme": "http", "path": path, "raw_path": path.encode(), "query_string": query.encode(),
                    "root_path": "", "headers": [(name.encode(), value.encode()) for name, value in {"host": host, **headers}.items() if value],
                    "client": ("127.0.0.1", 50000), "server": ("127.0.0.1", 7435)}, receive, send)
    return sent[0]["status"], b"".join(m.get("body", b"") for m in sent[1:])


class HostTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.file = pathlib.Path(folder.name) / "notes.txt"
        self.file.write_text("private")

    async def test_the_machines_own_names_are_served(self):
        for host in ("localhost:7435", "127.0.0.1:7435", "localhost", "127.0.0.1:7450"):
            self.assertEqual(await answer(host, "/native", f"path={self.file}"), (200, b"private"), host)

    async def test_any_other_name_is_refused(self):
        for host in ("attacker.example:7435", "localhost.attacker.example:7435", "192.168.1.4:7435", ""):
            status, body = await answer(host, "/native", f"path={self.file}")
            self.assertEqual(status, 400, host)
            self.assertNotIn(b"private", body)

    async def test_a_page_of_another_site_cannot_post(self):
        # As text a browser sends these without asking the daemon first.
        load = {"load_id": "a" * 32, "first_page_ms": 1}
        with patch.object(main, "_file_scheme_access", True), \
                patch.object(opens, "DB_PATH", self.file.with_name("opens.db")):
            async def post(origin):
                hint = await answer("127.0.0.1:7435", "/extension/file-access", "", "POST", b'{"allowed": false}',
                                    origin=origin, **{"content-type": "text/plain"})
                timing = await answer("localhost:7435", "/entry/abcdef/timing", "", "POST", json.dumps(load).encode(),
                                      origin=origin, **{"content-type": "text/plain"})
                return hint[0], timing[0]
            for origin in ("https://attacker.example", "http://localhost:3000", "null"):
                self.assertEqual(await post(origin), (403, 403), origin)
            self.assertTrue(main._file_scheme_access)
            self.assertFalse(opens.DB_PATH.exists())
            # The reader at a PDF's own address posts through the extension.
            self.assertEqual(await post("chrome-extension://abcdefghijklmnop"), (200, 204))
            self.assertFalse(main._file_scheme_access)
            self.assertEqual((await answer("localhost:7435", "/entry/abcdef/timing", "", "POST", json.dumps(load).encode(),
                                           origin="http://localhost:7435"))[0], 204)


if __name__ == "__main__":
    unittest.main()
