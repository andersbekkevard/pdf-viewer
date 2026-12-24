"""Compare paired blocks. Never filter slow samples, failed runs, or unmatched rows."""
import argparse
import csv
import hashlib
import json
import math
import random
import statistics
from collections import Counter, defaultdict
from pathlib import Path

JOURNEYS = {
    "cold": "Open a new local PDF",
    "resume": "Reopen at the saved page",
    "web": "Open a new web PDF",
    "text": "Searchable text on every page",
    "scroll": "Scroll half a screen with d",
    "jump": "Jump to a page number",
    "find": "Find text far ahead",
    "zoom": "Zoom in one step",
    "burst": "Finish four zoom steps",
    "switch": "Switch back to the previous PDF",
}
PERCENTILES = (50, 95)


def percentile(values, p):
    """Inclusive linear interpolation (R type 7), applied to all individual timings."""
    data = sorted(values)
    lo, f = divmod((len(data) - 1) * p, 100)
    lo = int(lo)
    return data[lo] if not f else data[lo] + f * (data[lo + 1] - data[lo]) / 100


def require(cond, message):
    if not cond:
        raise ValueError(message)


def load(files, single_response=False):
    trials, metadata, sources = {}, {}, {}
    for path in sorted(files):
        raw = path.read_bytes()
        records = [json.loads(line) for line in raw.splitlines()]
        info = records[0]["meta"]
        block = info["block"]
        rows = records[1:]
        require(block not in metadata, f"duplicate block {block}")
        require(len(rows) == info["count"] and rows, f"incomplete {path}")
        require(info["daemon"]["native_text"] and info["daemon"]["entries"] == 0, f"invalid daemon {path}")
        require(all(i["files"] for i in info["installed"]) and len(info["installed"]) == 2, f"extensions {path}")
        metadata[block] = info
        sources[path.name] = hashlib.sha256(raw).hexdigest()
        for off, row in enumerate(rows):
            require("failed" not in row, f"failed trial {path}")
            trial = row["trial"]
            require(trial == block * 1000 + off and row["block"] == block, f"bad trial order {path}")
            require(trial not in trials, f"duplicate trial {trial}")
            require(set(row["ms"]) == set(JOURNEYS), f"missing timing {trial}")
            require(all(math.isfinite(t) and t > 0 for t in row["ms"].values()), f"bad timing {trial}")
            trace = row["trace"]
            require(all(trace[k]["end"] > trace[k]["sent"] for k in ("scroll", "jump", "find", "zoom", "burst")),
                    f"input timing {trial}")
            requests = trace["web"]["requests"]
            require(requests and requests[0]["mode"] == "navigate", f"no web navigation {trial}")
            require(all(e["path"] == f'/{trial}/{row["doc"]}.pdf' for e in requests),
                    f"wrong web document {trial}")
            if single_response:
                require(len(requests) == 1, f"unexpected second web request {trial}")
                require(not row["gated"] or requests[0]["signed"], f"unsigned navigation {trial}")
            else:
                require(not row["gated"] or any(e["signed"] and e["mode"] == "cors" for e in requests),
                        f"missing authenticated retrieval {trial}")
                require(row["gated"] or any(e["mode"] == "direct" for e in requests),
                        f"missing public retrieval {trial}")
            trials[trial] = row
    return trials, metadata, sources


def controls(meta):
    # The original ten-action driver was a single file. Match its saved
    # results only with each other. New runs also pin the shared session.
    fields = ("driver", "browser", "host", "chip", "system", "node", "viewport", "delays", "fixtures")
    return {k: meta[k] for k in fields} | {
        "session": meta.get("session"), "installed": sorted(meta["installed"], key=lambda i: i["name"])
    }


def compare(before, after, output, draws=2000, single_response=False, before_single_response=False,
            reader_versions=None):
    a, ma, fa = load(before, before_single_response)
    b, mb, fb = load(after, single_response)
    require(a and a.keys() == b.keys() and ma.keys() == mb.keys(), "unpaired blocks")
    common = controls(next(iter(ma.values())))
    expected = common
    if reader_versions:
        old, new = reader_versions
        installed = {i["name"]: i for i in common["installed"]}
        require(set(installed) == {"Anders PDF Viewer", "Anders Vimium"}, "unexpected extensions")
        require(installed["Anders PDF Viewer"]["version"] == old, "wrong baseline reader")
        expected = common | {"installed": [i | {"version": new} if i["name"] == "Anders PDF Viewer" else i
                                          for i in common["installed"]]}
    require(all(controls(m) == common for m in ma.values()) and
            all(controls(m) == expected for m in mb.values()), "changed controls")
    extra = ("resume", "web", "switch")
    immediate = "text" in next(iter(a.values()))["trace"]["resume"]
    for run in (a, b):
        for row in run.values():
            for kind in extra:
                t = row["trace"][kind].get("text")
                valid = t is not None and math.isfinite(t) and t > 0
                require(valid if immediate else t is None, "incomplete or mixed stress measurements")
    blocks = defaultdict(list)
    for key in sorted(a):
        x, y = a[key], b[key]
        require((x["doc"], x["gated"]) == (y["doc"], y["gated"]), f"unmatched document {key}")
        require(x["trace"]["find"]["word"] == y["trace"]["find"]["word"], f"unmatched query {key}")
        require(x["trace"]["scroll"]["top"] == y["trace"]["scroll"]["top"], f"unmatched scroll {key}")
        for kind in ("zoom", "burst"):
            require(x["trace"][kind]["zoom"] == y["trace"][kind]["zoom"], f"unmatched width {key}")
        for kind in ("jump", "find", "zoom", "burst"):
            require(x["trace"][kind]["n"] == y["trace"][kind]["n"], f"unmatched {kind} destination {key}")
        blocks[x["block"]].append(key)
    labels = sorted(blocks)
    rng = random.Random(3529)
    resamples = [[key for k in rng.choices(labels, k=len(labels)) for key in blocks[k]]
                 for _ in range(draws if len(labels) >= 4 else 0)]
    output.mkdir(exist_ok=True, parents=True)
    summary = []
    breakdown = []

    def timings(key, p, ids):
        return tuple(percentile([run[i]["ms"][key] for i in ids], p) for run in (a, b))

    def measurement(x, y):
        return {"before_ms": round(x, 3), "target_ms": round(x / 2, 4), "after_ms": round(y, 3),
                "reduction_pct": round(100 * (1 - y / x), 2), "halved": y <= x / 2}

    for k, name in JOURNEYS.items():
        for p in PERCENTILES:
            x, y = timings(k, p, a.keys())
            samples = [100 * (1 - v / u) for ids in resamples for u, v in [timings(k, p, ids)]]
            interval = [round(percentile(samples, q / 10), 1) for q in (25, 975)] if samples else [None, None]
            summary.append(dict(key=k, action=name, percentile=p, n=len(a), **measurement(x, y),
                                low_pct=interval[0], high_pct=interval[1]))
            print(f"{k:7} p{p} {x:7.2f} -> {y:7.2f} ms {100*(1-y/x):6.1f}%  " + ("hit" if y <= x/2 else "miss"))
            for doc in [item["name"] for item in common["fixtures"]] + (["public", "signed"] if k == "web" else []):
                ids = [i for i in a if a[i]["doc"] == doc or ("signed" if a[i]["gated"] else "public") == doc]
                if ids:
                    breakdown.append(dict(key=k, group=doc, percentile=p, n=len(ids), **measurement(*timings(k, p, ids))))

    def write_csv(name, rows):
        with (output / name).open("w", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=list(rows[0]))
            writer.writeheader()
            writer.writerows(rows)

    write_csv("summary.csv", summary)
    write_csv("groups.csv", breakdown)
    if immediate:
        write_csv("additional-text.csv", [
            dict(action=kind, percentile=p, n=len(a), **measurement(*[
                percentile([row["trace"][kind]["text"] for row in run.values()], p) for run in (a, b)
            ]))
            for kind in extra for p in PERCENTILES
        ])
    write_csv("trials.csv", [dict(build=name, block=t["block"], trial=i, doc=t["doc"], signed=t["gated"],
                                  web_requests=len(t["trace"]["web"]["requests"]),
                                  load_1min=t["load"][0], **t["ms"]) for i in sorted(a)
                              for name, t in [("before", a[i]), ("after", b[i])]])
    win = sum(row["halved"] for row in summary)
    result = {"metadata": common, "after_installed": expected["installed"],
              "immediate": immediate, "trials_per_build": len(a), "blocks": len(labels),
              "before_first": sum(a[ids[0]]["at"] < b[ids[0]]["at"] for ids in blocks.values()),
              "percentile": "inclusive linear interpolation, R type 7", "resampled_blocks": len(resamples),
              "load_medians": [statistics.median(row["load"][0] for row in run.values()) for run in (a, b)],
              "documents": dict(Counter(t["doc"] for t in a.values())),
              "web_requests": [sum(len(t["trace"]["web"]["requests"]) for t in run.values()) for run in (a, b)],
              "signed": sum(t["gated"] for t in a.values()), "hits": win, "measurements": summary,
              "hashes": {"before": fa, "after": fb}}
    (output / "comparison.json").write_text(json.dumps(result, indent=2) + "\n")
    print(f"{win}/{len(summary)} targets, {len(a)} journeys per build, {len(labels)} paired blocks")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--before", required=True, type=Path, nargs="+")
    parser.add_argument("--after", required=True, type=Path, nargs="+")
    parser.add_argument("--out", dest="output", required=True, type=Path)
    parser.add_argument("--reader-versions", nargs=2, metavar=("BEFORE", "AFTER"),
                        help="require the specified PDF Viewer version in every block of each build")
    parser.add_argument("--single-response", action="store_true",
                        help="require the after build to use only Chrome's original web response")
    parser.add_argument("--before-single-response", action="store_true",
                        help="require one request in the before build for a comparison between stream handlers")
    compare(**vars(parser.parse_args()))
