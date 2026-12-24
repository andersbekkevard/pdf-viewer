"""Only pages on this machine's own names are the daemon's origin.

A site can point its own name at 127.0.0.1 (DNS rebinding). Its pages would
then be same-origin with the daemon and could read every answer."""
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import main  # noqa: E402


async def answer(host: str, path: str, query: str = "") -> tuple[int, bytes]:
    sent = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)
    await main.app({"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET",
                    "scheme": "http", "path": path, "raw_path": path.encode(), "query_string": query.encode(),
                    "root_path": "", "headers": [(b"host", host.encode())] if host else [],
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


if __name__ == "__main__":
    unittest.main()
