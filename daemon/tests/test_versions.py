"""Kept page images, icons and recognized text carry a version set by hand.

Making them again is slow (a book's text recognition takes minutes), so an
edit does not discard them by itself, as it does for the text layer
(markup.TEXT_VERSION). Whoever edits the code that makes them has to decide.
This test notices the edit: `versions.json` holds, for each version, a digest
of the code behind it, without comments and docstrings. After deciding:

    uv run --python 3.12 --directory daemon python tests/test_versions.py --accept
"""
import ast
import hashlib
import importlib.metadata
import json
import pathlib
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import markup
import ocr
import pdfium_doc
import reader

DAEMON = pathlib.Path(reader.__file__).parent
RECORD = pathlib.Path(__file__).with_name("versions.json")
# version → (its value now, the functions whose result is kept, other files)
KEPT = {
    "reader.RASTER_VERSION": (reader.RASTER_VERSION, ("pdfium_doc.render_raster",), ()),
    "markup.ICON_VERSION": (f"{markup.ICON_VERSION} at {markup.ICON_SIZE} px", ("pdfium_doc.figure_icon",), ()),
    "ocr.OCR_VERSION": (ocr.OCR_VERSION, ("ocr.recognize_page",), ("ocr_vision.swift",)),
    "pdfium_doc.OCR_TEXT_VERSION": (pdfium_doc.OCR_TEXT_VERSION, ("pdfium_doc._page_lines", "ocr.needs_ocr"), ()),
}


def _definitions(module: str) -> dict[str, list[ast.stmt]]:
    """Name → the statements that define it, `if` blocks of a module included."""
    found: dict[str, list[ast.stmt]] = {}

    def visit(body):
        for node in body:
            if isinstance(node, ast.If):
                visit(node.body)
                visit(node.orelse)
            elif isinstance(node, (ast.FunctionDef, ast.ClassDef)):
                found.setdefault(node.name, []).append(node)
            elif isinstance(node, (ast.Assign, ast.AnnAssign)):
                for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                    for name in ast.walk(target):
                        if isinstance(name, ast.Name):
                            found.setdefault(name.id, []).append(node)

    visit(ast.parse((DAEMON / f"{module}.py").read_text(encoding="utf-8")).body)
    return found


def _bare(node: ast.stmt) -> str:
    for inner in ast.walk(node):
        body = getattr(inner, "body", None)
        if isinstance(inner, (ast.FunctionDef, ast.ClassDef)) and ast.get_docstring(inner) is not None:
            inner.body = body[1:] or [ast.Pass()]
    return ast.dump(node)  # ast.unparse differs between releases of 3.12


def digest(entries: tuple[str, ...], files: tuple[str, ...]) -> str:
    """Of these functions and everything they use in the daemon's modules."""
    modules = {name: _definitions(name) for name in ("pdfium_doc", "ocr")}
    versions = {name.split(".")[1] for name in KEPT}
    todo, seen = [tuple(entry.split(".")) for entry in entries], {}
    while todo:
        module, name = todo.pop()
        if (module, name) in seen or name in versions or name not in modules[module]:
            continue
        nodes = modules[module][name]
        seen[module, name] = "\n".join(map(_bare, nodes))
        for node in nodes:
            for inner in ast.walk(node):
                if isinstance(inner, ast.Name):
                    todo.append((module, inner.id))
                elif isinstance(inner, ast.Attribute) and isinstance(inner.value, ast.Name) and inner.value.id in modules:
                    todo.append((inner.value.id, inner.attr))
    made_by = [f"{module}.{name}={seen[module, name]}" for module, name in sorted(seen)]
    made_by += [(DAEMON / file).read_text(encoding="utf-8") for file in files]
    made_by.append(importlib.metadata.version("pypdfium2"))
    return hashlib.sha256("\n".join(made_by).encode()).hexdigest()[:16]


def now() -> dict[str, list]:
    return {name: [value, digest(entries, files)] for name, (value, entries, files) in KEPT.items()}


class VersionsTest(unittest.TestCase):
    maxDiff = None

    def test_code_behind_a_kept_result_changed_only_with_a_decision(self):
        recorded, current = json.loads(RECORD.read_text()), now()
        for name in KEPT:
            with self.subTest(version=name):
                self.assertEqual(recorded.get(name), current[name], f"""
The code behind {name} changed. Would the same PDF now give another result?
  yes: raise {name}, so that kept results are made again
  no:  leave it
Then record the decision: uv run --python 3.12 --directory daemon python tests/test_versions.py --accept""")

    def test_an_edit_deep_in_the_text_code_is_noticed(self):
        tree = _definitions("pdfium_doc")
        tree["_join_rows"][0].body.append(ast.parse("return []").body[0])
        before = digest(("pdfium_doc._page_lines",), ())
        with patch.dict(globals(), {"_definitions": lambda module: tree if module == "pdfium_doc" else {}}):
            self.assertNotEqual(digest(("pdfium_doc._page_lines",), ()), before)

    def test_an_edit_to_the_text_code_rebuilds_stored_text_by_itself(self):
        """test_reader.py, test_invalidation: another TEXT_VERSION reads the pages again."""
        with tempfile.TemporaryDirectory() as temp:
            for module in (markup, pdfium_doc, ocr):
                edited = pathlib.Path(temp) / f"{module.__name__}.py"
                (pathlib.Path(temp) / "pdfium_text_bindings.pxd").write_bytes((DAEMON / "pdfium_text_bindings.pxd").read_bytes())
                edited.write_bytes((DAEMON / edited.name).read_bytes() + b"\nEDITED = 1\n")
                with self.subTest(module.__name__), patch.object(module, "__file__", str(edited)):
                    self.assertNotEqual(markup._text_version(), markup.TEXT_VERSION)
        self.assertEqual(markup._text_version(), markup.TEXT_VERSION)


if __name__ == "__main__":
    if sys.argv[1:] == ["--accept"]:
        RECORD.write_text(json.dumps(now(), indent=2) + "\n")
        print(RECORD.read_text())
    else:
        unittest.main()
