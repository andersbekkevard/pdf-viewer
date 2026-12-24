"""Worker processes serve one daemon and end with it."""
import os
import pathlib
import signal
import subprocess
import sys
import tempfile
import time
import unittest

DAEMON = pathlib.Path(__file__).resolve().parents[1]
PARENT = """
import pathlib, sys, time
import reader
if __name__ == "__main__":
    pool = reader.Reader(pathlib.Path(sys.argv[1]), workers=2)
    pool.start_workers()
    pool._run(reader._worker_ready)
    while len(pool.pool()._processes) < 2:
        time.sleep(0.05)
    print(*pool.pool()._processes, flush=True)
    time.sleep(600)
"""


def running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


class WorkerTest(unittest.TestCase):
    def test_workers_of_a_killed_daemon_end(self):
        with tempfile.TemporaryDirectory() as folder:
            script = pathlib.Path(folder) / "parent.py"
            script.write_text(PARENT)
            parent = subprocess.Popen([sys.executable, str(script), folder], stdout=subprocess.PIPE, text=True,
                                      env={**os.environ, "PYTHONPATH": str(DAEMON)})
            workers = [int(pid) for pid in parent.stdout.readline().split()]
            parent.stdout.close()
            try:
                self.assertEqual(len(workers), 2)
                self.assertTrue(all(map(running, workers)))
                parent.kill()
                parent.wait()
                deadline = time.monotonic() + 30
                while any(map(running, workers)) and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertFalse([pid for pid in workers if running(pid)])
            finally:
                parent.kill()
                parent.wait()
                for pid in filter(running, workers):
                    os.kill(pid, signal.SIGKILL)


if __name__ == "__main__":
    unittest.main()
