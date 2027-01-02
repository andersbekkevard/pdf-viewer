"""Real pushes to a throwaway remote, through .githooks/pre-push."""
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
CHECK = '#!/bin/sh\necho ran >> "$HOME/ran"\n[ -z "${GIT_DIR:-}" ] || exit 1\ngrep -q good code.py\n'


class PushCheck(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = pathlib.Path(temp.name)
        self.repo = self.home / "repo"
        self.env = {**{k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "XDG_"))},
                    "HOME": temp.name, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_AUTHOR_NAME": "T", "GIT_AUTHOR_EMAIL": "t@example.invalid",
                    "GIT_COMMITTER_NAME": "T", "GIT_COMMITTER_EMAIL": "t@example.invalid"}
        for args in (("--bare", str(self.home / "remote.git")), (str(self.repo),)):
            subprocess.run(["git", "init", "-q", "-b", "main", *args], env=self.env, check=True)
        (self.repo / ".githooks").mkdir()
        shutil.copy(ROOT / ".githooks/pre-push", self.repo / ".githooks/pre-push")
        self.write("scripts/check.sh", CHECK).chmod(0o755)
        self.write("scripts/tests/test_docs.py", "import pathlib\nassert 'broken' not in pathlib.Path('a.md').read_text()\n")
        self.write("a.md", "text")
        self.write("code.py", "good")
        self.git("remote", "add", "origin", str(self.home / "remote.git"))
        self.commit()
        self.git("push", "-q", "-u", "origin", "main")
        self.git("config", "core.hooksPath", ".githooks")

    def write(self, name, text):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    def git(self, *args, check=True):
        return subprocess.run(["git", "-C", str(self.repo), *args], env=self.env, check=check,
                              capture_output=True, text=True)

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "change")

    def push(self, *args):
        """(whether it went through, how often check.sh ran, what was said)"""
        ran = self.home / "ran"
        ran.unlink(missing_ok=True)
        done = self.git("push", *(args or ("origin", "main")), check=False)
        return done.returncode == 0, len(ran.read_text().split()) if ran.exists() else 0, done.stderr

    def test_code_that_fails_is_refused_and_goes_through_when_mended(self):
        self.write("code.py", "bad")
        self.commit()
        went, ran, said = self.push()
        self.assertEqual((went, ran), (False, 1))
        self.assertIn("push-check: refused", said)
        self.write("code.py", "good again")
        self.commit()
        self.assertEqual(self.push()[:2], (True, 1))

    def test_the_commit_counts_and_not_the_files_beside_it(self):
        self.write("code.py", "bad")
        self.commit()
        self.write("code.py", "good, but not committed")
        self.assertEqual(self.push()[:2], (False, 1))
        self.commit()
        self.write("code.py", "bad, but not committed")
        self.assertEqual(self.push()[:2], (True, 1))
        self.assertEqual((self.repo / "code.py").read_text(), "bad, but not committed")

    def test_a_change_of_text_runs_only_the_check_of_the_text(self):
        self.write("a.md", "other text")
        self.commit()
        self.assertEqual(self.push()[:2], (True, 0))
        self.write("a.md", "broken link")
        self.commit()
        self.assertEqual(self.push()[:2], (False, 0))

    def test_a_new_branch_counts_from_main_and_a_deleted_one_is_let_go(self):
        self.git("switch", "-q", "-c", "other")
        self.assertEqual(self.push("origin", "other")[:2], (True, 0))
        self.write("code.py", "bad")
        self.commit()
        self.assertEqual(self.push("origin", "other")[:2], (False, 1))
        self.assertEqual(self.push("origin", ":other")[:2], (True, 0))

    def test_a_lock_left_behind_or_a_lost_checkout_does_not_stop_a_push(self):
        self.write("code.py", "good 2")
        self.commit()
        self.assertTrue(self.push()[0])
        cache = self.home / ".cache/pdf-viewer"
        tree = next(p for p in cache.iterdir() if p.is_dir())
        shutil.rmtree(tree)
        lock = cache / f"{tree.name}.lock"
        lock.mkdir()
        (lock / "pid").write_text("999999999")
        self.write("code.py", "good 3")
        self.commit()
        self.assertEqual(self.push()[:2], (True, 1))
        self.assertFalse(lock.exists())


if __name__ == "__main__":
    unittest.main()
