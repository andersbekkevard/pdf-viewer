"""Compare every line and link on the native path to the Python implementation.

Run from daemon/ using uv. Only worker processes read documents.
"""
import json
import os
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

sys.path.insert(0, os.getcwd())


def check(path: str) -> dict:
    import importlib
    import pdfium_doc as doc

    os.environ["PDF_VIEWER_PYTHON_TEXT"] = "1"
    importlib.reload(doc)
    reference = doc._page_lines
    sized = doc._sized_lines
    del os.environ["PDF_VIEWER_PYTHON_TEXT"]
    importlib.reload(doc)
    if not doc.NATIVE_TEXT:
        raise RuntimeError("native scanner missing or out of date")
    native = doc._page_lines
    n_sized = doc._sized_lines
    doc._sized_lines = sized
    original = doc.metadata(path)
    doc._sized_lines = n_sized
    if original != doc.metadata(path):
        raise ValueError(f"metadata mismatch for {Path(path).name}")
    n = len(doc.page_sizes(path))
    lines = links = 0
    for i in range(0, n, 8):
        end = min(i + 8, n)
        doc._page_lines = reference
        expected = doc.pages_layer(path, i, end)
        doc._page_lines = native
        actual = doc.pages_layer(path, i, end)
        for j, (before, after) in enumerate(zip(expected, actual, strict=True)):
            if before != after:
                raise ValueError(f"layer mismatch at {Path(path).name} page {i+j+1}")
            lines += len(after[0])
            links += len(after[1])
    return {"document": Path(path).name, "pages": n, "lines": lines, "links": links}


if __name__ == "__main__":
    paths = [str(Path(p).resolve()) for p in sys.argv[1:]]
    if not paths:
        raise SystemExit("pass one or more PDF files")
    with ProcessPoolExecutor(max_workers=min(4, len(paths))) as pool:
        for row in pool.map(check, paths):
            print(json.dumps(row), flush=True)
