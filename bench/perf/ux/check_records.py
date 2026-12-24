"""Replay a measured block pair and check that broken records cannot earn a speedup."""

import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from score_tasks import TASKS, load, reduction


def check(source):
    load(source)
    schedule = json.loads((source / "schedule.json").read_text())
    schedule["order"] = schedule["order"][:4]
    files = [f"{arm}-{block:04d}.jsonl" for block, arm in schedule["order"]]
    first, second = files[:2]
    baseline = {task: 1 for task in TASKS}
    assert abs(reduction(baseline, dict.fromkeys(TASKS, .6)) - 40) < 1e-6
    assert abs(reduction(baseline, dict(baseline, quote=2, turn=.5))) < 1e-6

    with TemporaryDirectory(prefix="pdfv-score-") as directory:
        scratch = Path(directory)
        plan = scratch / "schedule.json"
        plan.write_text(json.dumps(schedule))
        for name in files:
            (scratch / name).write_bytes((source / name).read_bytes())
        load(scratch)
        before = json.loads((source / first).read_text().splitlines()[0])["meta"]

        def reject(message):
            try:
                load(scratch)
            except ValueError as error:
                if message not in str(error):
                    raise
                print("Rejected", message)
                return
            raise AssertionError(f"Accepted invalid evidence for {message}")

        cases = [
            ("driver mismatch", ("meta", "driver"), ""),
            ("changed conditions", ("meta", "browser"), "other"),
            ("reused cache", ("meta", "daemon", "cache_dir"), before["daemon"]["cache_dir"]),
            ("unexpected starting cache", ("meta", "daemon", "entries"), 1),
            ("extension access", ("meta", "installed", 0, "files"), False),
            ("missing extension version", ("meta", "installed", 0, "version"), None),
            ("viewport", ("meta", "viewport", "height"), 450),
            ("web conditions", ("meta", "delays", "rtt"), 0),
            ("bad trial", ("trial",), -1),
            ("unexpected clock", ("clock",), "wall"),
            ("inconsistent clock", ("ms", "page"), .001),
            ("incomplete task list", ("ms", "page"), None),
            ("overlapping task clocks", ("trace", "pin", "start"), 0),
            ("wrong quotation", ("trace", "quote", "valid"), False),
            ("wrong distance", ("trace", "scan", "delta"), 0),
            ("wrong page schedule", ("trace", "page", "n"), 1),
            ("wrong landing or zoom", ("trace", "zoom", "enlarged"), 1.01),
            ("missing citation", ("trace", "webQuote", "valid"), False),
            ("wrong origin", ("trace", "webQuote", "requests", 0, "mode"), "cors"),
            ("incomplete document", ("trace", "reopened", "lines"), False),
            ("inexact return", ("trace", "resume", "finalError"), 3),
            ("inexact return", ("trace", "switch", "corrected"), True),
            ("invalid system load", ("load", 0), -1),
            ("out of order", ("at",), 0),
        ]
        raw = (source / second).read_text()
        evidence = scratch / second
        for message, keys, value in cases:
            rows = [json.loads(row) for row in raw.splitlines()]
            item = rows[0 if keys[0] == "meta" else 1]
            for part in keys[:-1]:
                item = item[part]
            if value is None:
                del item[keys[-1]]
            else:
                item[keys[-1]] = value
            evidence.write_text("".join(json.dumps(row) + "\n" for row in rows))
            reject(message)
        evidence.write_text("\n".join(raw.splitlines()[:-1]))
        reject("wrong number of records")
        evidence.write_text(raw)
        if len(files) == 4:
            repeat = scratch / files[2]
            saved = repeat.read_text()
            rows = [json.loads(row) for row in saved.splitlines()]
            rows[0]["meta"]["installed"][0]["version"] += ".99"
            repeat.write_text("".join(json.dumps(row) + "\n" for row in rows))
            reject("changed extensions within")
            repeat.write_text(saved)
        order = schedule["order"]
        plan.write_text(json.dumps(dict(schedule, order=order[:2][::-1] + order[2:])))
        reject("incorrect paired order")
        plan.write_text(json.dumps(schedule))
        (scratch / "unscheduled.jsonl").write_text(raw)
        reject("unscheduled results")
        print(f"Passed original run, two score controls and {len(cases) + 3 + (len(files) == 4)} rejection checks.")


if __name__ == "__main__":
    check(Path(sys.argv[1]))
