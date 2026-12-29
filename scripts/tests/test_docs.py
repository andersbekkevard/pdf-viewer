"""The documents name only what exists: every relative link, every file in the
repository a living document names in backticks, and every option it gives a
script. Plans, reports and decision records keep the names of their time, so
only their links are checked."""
import pathlib
import re
import subprocess
import unittest

REPO = pathlib.Path(__file__).resolve().parents[2]
HISTORY = ("docs/plans/", "docs/adr/", "docs/reader-text-selection-report.md", "docs/reading-ux-verification.md",
           "conversations/", "TODO.md", "bench/history/", "bench/perf/RESULTS", "bench/reader/RESULTS")
TOP = sorted(path.name for path in REPO.iterdir() if path.is_dir() and not path.name.startswith((".", "node_modules")))
NAMED = re.compile(r"`((?:%s)/[\w./-]+\.(?:md|py|js|cjs|mjs|sh|css|json|html|swift))[`: ]" % "|".join(TOP))
LINK = re.compile(r"\]\((?!https?:|mailto:|#)([^)\s]+)\)")
OPTION = re.compile(r"((?:scripts|bench)/[\w./-]+(?:\.sh|\.py|\.cjs|/drive))((?:[ \t]+[^\s`|&;]+)+)")

SHARED = {"dom", "toast"}  # helpers of every module


def documents():
    listed = subprocess.run(["git", "ls-files", "-co", "--exclude-standard", "*.md"], cwd=REPO, capture_output=True, text=True, check=True)
    for name in listed.stdout.split():
        if (REPO / name).is_file():
            yield name, (REPO / name).read_text(encoding="utf-8")


def living():
    return ((name, text) for name, text in documents() if not name.startswith(HISTORY))


class DocsTest(unittest.TestCase):
    def test_links_resolve(self):
        missing = [f"{name} → {target}" for name, text in documents() if not name.startswith("conversations/")
                   for target in LINK.findall(text)
                   if not ((REPO / name).parent / target.split("#")[0]).exists()]
        self.assertEqual(missing, [])

    def test_named_files_exist(self):
        missing = [f"{name} → {file}" for name, text in living() for file in NAMED.findall(text)
                   if not (REPO / file).exists()]
        self.assertEqual(missing, [])

    def test_options_exist(self):
        missing = []
        for name, text in living():
            for script, rest in OPTION.findall(text):
                file = REPO / script
                if not file.is_file():
                    continue
                code = file.read_text(encoding="utf-8")
                # A wrapper passes its options on to the program beside it.
                beside = file.with_suffix(".cjs")
                code += beside.read_text(encoding="utf-8") if beside.is_file() else ""
                missing += [f"{name} → {script} {option}" for option in re.findall(r"(?<!\S)--[a-z][\w-]*", rest)
                            if option not in code]
        self.assertEqual(missing, [])

    def test_map_names_every_overlay_module_and_only_real_ones(self):
        """docs/map.md: the Code column says `zoom` for assets/overlay-zoom.js, the
        Check column names groups of verify-overlay."""
        rows = [line.split("|") for line in (REPO / "docs/map.md").read_text(encoding="utf-8").splitlines()
                if line.startswith("| ")][1:]
        words = lambda column: {word for row in rows for word in re.findall(r"`([a-z]+)`", row[column])}
        modules = {path.stem.removeprefix("overlay-") for path in (REPO / "assets").glob("overlay-*.js")}
        self.assertEqual(words(3) - modules, set(), "no such module")
        self.assertEqual(modules - words(3) - SHARED, set(), "in no row of docs/map.md")
        groups = re.search(r"const GROUPS = \[(.*?)\]", (REPO / "scripts/verify-overlay.cjs").read_text(encoding="utf-8"), re.S)
        named = {word for row in rows for part in re.split(r"[,;]", row[4]) for word in re.findall(r"^\s*([a-z]+)\s*$", part)}
        self.assertEqual(set(re.findall(r"'(\w+)'", groups[1])) ^ (named - {"extension"}), set())


if __name__ == "__main__":
    unittest.main()
