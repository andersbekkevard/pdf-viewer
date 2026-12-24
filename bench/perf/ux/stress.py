"""Produce a second, independent input pattern without changing the main driver."""
from pathlib import Path
import sys


def main(directory):
    directory.mkdir(exist_ok=False, parents=True)
    here = Path(__file__).parent
    driver = (here / "run.cjs").read_text()
    # Keep the position-save wait and the cadence of repeated minus presses.
    # Remove the pauses after typing a destination, choosing a document and
    # before the first zoom. Playwright still waits for the real controls.
    for before, after, count in [
        ("  await pause(80);", "", 2),
        ("  await pause(100);", "", 1),
        ("  await allText(doc);\n  await pause(210);", "  trace.resume.text = (await allText(doc)).text;", 1),
        ("  await allText(doc);\n  await pause(200);", "  trace.web.text = (await allText(doc)).text;\n  await pause(200);", 1),
        ("  assert(ms.switch > 0);", """  assert(ms.switch > 0);
  trace.switch.text = (await allText(doc)).text + trace.switch.navigation;""", 1),
    ]:
        if driver.count(before) != count:
            raise ValueError("main driver changed, check stress controls")
        driver = driver.replace(before, after)
    (directory / "run.cjs").write_text(driver)
    (directory / "session.cjs").write_bytes((here / "session.cjs").read_bytes())
    (directory / "pairs.py").write_bytes((here / "pairs.py").read_bytes())


if __name__ == "__main__":
    main(Path(sys.argv[1]))
