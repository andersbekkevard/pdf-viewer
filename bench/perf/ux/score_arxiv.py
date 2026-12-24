"""Audit first visits against their preselected addresses. This never contacts arXiv."""
import argparse
import json
import math
from pathlib import Path
import re

from compare import percentile, require


def check_open(row):
    """Recompute the full-page time. A labelled preview cannot satisfy the goal."""
    name = row["paper"]
    nav, = [event for event in row["io"] if event["type"] == "navigation"]
    require(nav["status"] == 200 and nav["mime"] == "application/pdf", f"{name} did not return a PDF")
    require(row["bytes"] > 0 and re.fullmatch("[0-9a-f]{64}", row["sha"]), f"{name} lacks a source")
    if nav.get("length") and not nav.get("gzip"):
        require(nav["length"] == row["bytes"], f"{name} has a truncated source")
    obs, after = row["obs"], row["after"]
    require(obs["nav"]["transferSize"] > 0, f"{name} lacks a fresh transfer")
    require(obs["at"] and obs["match"] and obs["active"] == "visible" and obs["pages"] >= row["page"],
            f"{name} did not show the requested page")
    require(min(obs["natural"]) > 1 and obs["lines"] > 0 and row["selection"]["count"] > 0,
            f"{name} lacks pixels or selectable text")
    require(after["alive"] and after["pixels"] and after["selection"] and after["top"] <= 2
            and after["lines"] == obs["lines"], f"{name} changed during handoff")
    times = obs["times"]
    require(max(times[k] for k in ("controls", "landingText", "raster", "sharp"))
            <= times["painted"] <= times["press"] <= times["scrolled"], f"{name} has inconsistent events")
    high = obs["dt"] - row["start"] + times["painted"]
    wall = obs["wall"]["painted"] - row["start"]
    expected = wall if wall > round(high, 1) + 2 else high
    # The independent observer has integer milliseconds, so it can round
    # down by less than one millisecond relative to the frame timestamp.
    require(abs(row["paint"] - expected) <= .051 and 0 < row["paint"] <= row["observed"] + 1
            and 0 < row["observed"] <= row["responsive"] <= row["stored"] <= row["full"]
            and math.isfinite(row["full"]), f"{name} has inconsistent timing")


def score(batches):
    papers, caches, completed, failures = set(), set(), [], []
    build = None
    for plan, result in batches:
        info, *rows = map(json.loads, result.read_bytes().splitlines())
        meta = info["meta"]
        selected = json.loads(plan.read_bytes())
        require(0 < len(selected) == len(rows) == meta["count"], f"incomplete batch in {result}")
        require(meta["delays"] is None and not meta["fixtures"], f"replay in {result}")
        cache = meta["daemon"]["cache_dir"]
        require(cache and cache not in caches, f"missing or reused cache in {result}")
        caches.add(cache)
        versions = {e["name"]: e["version"] for e in meta["installed"]}
        require(versions.get("Anders PDF Viewer") and versions.get("Anders Vimium")
                and all(e["files"] for e in meta["installed"]), f"missing viewer or Vimium in {result}")
        require(meta["daemon"]["engine"] == "reader" and meta["daemon"]["status"] == "ok",
                f"reader unavailable in {result}")
        current = (meta["browser"], versions, meta["daemon"]["native_text"], meta["viewport"])
        require(build is None or current == build, f"mixed versions or settings in {result}")
        build = current
        for i, (entry, row) in enumerate(zip(selected, rows, strict=True)):
            name = entry["paper"]
            require(re.fullmatch(r"\d{4}\.\d{4,5}(?:v[1-9]\d*)?", name), f"bad identifier {name}")
            base = name.split("v")[0]
            require(base not in papers, f"repeat visit to {base}")
            papers.add(base)
            require(type(entry["page"]) is int and entry["page"] >= 1
                    and (not entry.get("plain") or entry["page"] == 1), f"invalid page for {name}")
            require(row["index"] == i and row["paper"] == name and row["page"] == entry["page"]
                    and row.get("plain", False) == entry.get("plain", False), f"unexpected visit in {result}")
            require(row["live"] is True and row["empty"] is True, f"{name} was not a first visit")
            if "failure" in row:
                failures.append({"paper": name, "failure": row["failure"]})
            else:
                check_open(row)
                completed.append(row)
    require(papers, "no visits")
    timings = {}
    for key in ("paint", "observed", "responsive", "full"):
        values = [r[key] for r in completed]
        if values:
            timings[key] = {"p50": round(percentile(values, 50), 1), "p95": round(percentile(values, 95), 1),
                            "slowest": max(values), "under_1s": sum(v < 1000 for v in values)}
    return {"selected": len(papers), "completed": len(completed), "failures": failures,
            "misses_ms": {r["paper"]: r["paint"] for r in completed if r["paint"] >= 1000},
            "timings_ms": timings}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--batch", nargs=2, action="append", required=True, type=Path, metavar=("PLAN", "RESULT"))
    args = parser.parse_args()
    try:
        report = score(args.batch)
    except (OSError, KeyError, TypeError, ValueError) as exc:
        parser.error(str(exc))
    print(json.dumps(report, indent=2))
    return int(bool(report["failures"] or report["misses_ms"]))


if __name__ == "__main__":
    raise SystemExit(main())
