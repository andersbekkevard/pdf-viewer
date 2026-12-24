"""Run setup in a disposable home. The launchctl stub never touches the Mac."""
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
PLIST = "com.anders.pdf_viewer.plist"


class ReaderSetupTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.repo = self.home / "checkout"
        self.template = self.repo / "launchd" / PLIST
        self.installed = self.home / "Library/LaunchAgents" / PLIST
        self.installed.parent.mkdir(parents=True)
        for folder in ("scripts", "launchd", "assets"):
            (self.repo / folder).mkdir(parents=True)
        shutil.copyfile(ROOT / "launchd" / PLIST, self.template)
        for script, body in (
            (self.repo / "scripts/doctor.sh", "exit 0"),
            (self.home / "uv", "exit 1"),
            (self.home / "curl", 'echo "wait for health" >> "$HOME/calls"'),
            (self.home / "launchctl", """
                echo "$1" >> "$HOME/calls"
                case "$1" in
                    print)
                        if [ -e "$HOME/stopping" ]; then
                            mv "$HOME/stopping" "$HOME/absent"
                        elif [ -e "$HOME/absent" ]; then
                            exit 113
                        fi
                        echo "    spawn type = $TEST_TYPE" ;;
                    bootout) touch "$HOME/stopping" ;;
                    bootstrap)
                        [ ! -e "$HOME/stopping" ] || exit 5
                        rm -f "$HOME/absent" ;;
                esac
            """),
        ):
            script.write_text("#!/bin/sh\n" + body + "\n")
            script.chmod(0o755)

    def run_setup(self, **variables):
        subprocess.run(
            ["/bin/bash", str(ROOT / "scripts/setup.sh")], check=True, capture_output=True,
            env={"PATH": f"{self.home}:/usr/bin:/bin", "HOME": str(self.home),
                 "PDF_VIEWER_REPO": str(self.repo), **variables},
        )
        trace = self.home / "calls"
        calls = trace.read_text().splitlines() if trace.exists() else []
        trace.unlink(missing_ok=True)
        return calls

    def test_current_service_is_left_alone(self):
        self.assertEqual(self.run_setup(PDF_VIEWER_PLIST_OUT=str(self.installed)), [])
        config = plistlib.loads(self.installed.read_bytes())
        self.assertEqual(config["ProcessType"], "Standard")
        self.assertEqual(config["WorkingDirectory"], str(self.repo / "daemon"))
        self.assertIn(str(self.repo / "daemon/.venv/bin/uvicorn"), config["ProgramArguments"][-1])
        self.assertEqual(self.run_setup(TEST_TYPE="daemon (3)"), ["print"])

    def test_running_background_job_is_reloaded_once_even_with_matching_symlink(self):
        rendered = self.home / PLIST
        self.run_setup(PDF_VIEWER_PLIST_OUT=str(rendered))
        self.installed.symlink_to(rendered)
        self.assertEqual(self.run_setup(TEST_TYPE="background (5)"),
                         ["print", "bootout", "print", "print", "bootstrap", "wait for health"])
        self.assertTrue(self.installed.is_symlink())
        self.assertEqual(self.run_setup(TEST_TYPE="daemon (3)"), ["print"])


if __name__ == "__main__":
    unittest.main()
