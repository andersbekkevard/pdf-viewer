"""Score all complete paired reading tasks. No dependencies or silent exclusions."""
import argparse
import csv
import hashlib
import json
import math
import random
import statistics
from collections import Counter
from pathlib import Path

from compare import percentile, require

TASKS = {
    "openFind": "Open a local file and find a passage",
    "quote": "Select and copy a cited quotation",
    "scan": "Move three lines and reverse one",
    "skim": "Skim three half screens",
    "page": "Type a page number and jump",
    "turn": "Read the next page and come back",
    "zoom": "Magnify and return to fit",
    "retrace": "Find a distant match and return",
    "pin": "Return to a pinned passage",
    "resume": "Reopen at the same line",
    "webQuote": "Open a web file, find and cite",
    "switch": "Switch back to the same line",
}
DOCUMENTS = ("report", "slides", "journal", "book")
GOAL = 0.6


def read_block(path, block, count):
    records = [json.loads(line) for line in path.read_text().splitlines()]
    require(len(records) == count + 1, f"wrong number of records in {path}")
    meta, data = records[0]["meta"], records[1:]
    require(meta["block"] == block and meta["count"] == count, f"wrong block {path}")
    require(meta["daemon"]["native_text"] and meta["daemon"]["entries"] == 0, "unexpected starting cache")
    require(len(meta["installed"]) == 2 and all(i["files"] for i in meta["installed"]), "extension access")
    require({i["name"] for i in meta["installed"]} == {"Anders Vimium", "Anders PDF Viewer"}, "extensions")
    require(meta["delays"] == {"rtt": 60, "mbps": 100}, "web conditions")
    require(meta["viewport"] == {"width": 1352, "height": 878}, "viewport")
    require([item["name"] for item in meta["fixtures"]] == list(DOCUMENTS), "fixture set")
    require([item["pages"] for item in meta["fixtures"]] == [24, 64, 192, 768], "fixture lengths")
    for i, row in enumerate(data):
        trial = block * 1000 + i
        require("failed" not in row and row["block"] == block and row["trial"] == trial, "bad trial")
        index = (i + block) % len(DOCUMENTS)
        require(row["doc"] == DOCUMENTS[index] and row["gated"] == (i//4 + block + index) % 2, "wrong case")
        pages = meta["fixtures"][index]["pages"]
        ms, trace = row["ms"], row["trace"]
        require(set(ms) == set(TASKS), "incomplete task list")
        require(row["clock"] == "driver-monotonic", "unexpected clock")
        last_end = 0
        for key in TASKS:
            duration = ms[key]
            t = trace[key]
            require(t["start"] >= last_end, "overlapping task clocks")
            last_end = t["end"]
            require(math.isfinite(duration) and duration > 0 and abs(t["end"] - t["start"] - duration) < .0051,
                    f"inconsistent clock {key} {trial}")
        for label in ("local", "reopened", "web", "switched"):
            t = trace[label]
            require(t["pages"] == pages and t["lines"] and t["text"] > 0, "incomplete document")
        require(trace["local"]["keys"] >= 5 and trace["web"]["keys"] >= 5, "no keyboard input")
        require(trace["openFind"]["n"] == trace["quote"]["n"] == math.floor(pages*(.25+.04*(trial%4))+.5)
                and trace["quote"]["valid"] and trace["quote"]["length"] > 30, "wrong quotation")
        require(trace["page"]["n"] == math.floor(pages*(.46+.02*(trial%5))+.5)
                and trace["retrace"]["dest"] == math.floor(pages*.86), "wrong page schedule")
        require(abs(trace["pin"]["y"]+112)<=1.1, "pin must be inside the page")
        require(all(0<trace[k]["opening"]<ms[k] for k in ("openFind","webQuote")) and
                trace["webQuote"]["opening"]<trace["webQuote"]["found"]<ms["webQuote"] and
                0<trace["turn"]["forward"]<ms["turn"] and 0<trace["retrace"]["find"]<ms["retrace"],
                "missing intermediate action")
        require(abs(trace["scan"]["delta"] - 120) <= .8 and trace["skim"]["step"] == 439
                and abs(trace["skim"]["delta"] - 3*trace["skim"]["step"]) <= .8, "wrong distance")
        fit = min(4/3, .85 * meta["viewport"]["width"] / meta["fixtures"][index]["width"])
        zoom = trace["zoom"]
        require(abs(trace["page"]["y"] - 8) < 1.1 and abs(zoom["fit"] - fit) < .0002
                and abs(zoom["enlarged"] - math.floor(fit / .9 * 1000 + .5) / 1000) < .0002,
                "wrong landing or zoom")
        require(trace["webQuote"]["valid"] and trace["webQuote"]["n"] == trace["retrace"]["dest"],
                "missing citation")
        requests = trace["webQuote"]["requests"]
        require(len(requests) == 1 and requests[0]["mode"] == "navigate" and
                requests[0]["path"] == f'/{trial}/{row["doc"]}.pdf' and
                requests[0]["signed"] == row["gated"], "wrong origin, session or second request")
        require(all(trace[k]["n"] == trace["page"]["n"] for k in ("turn","zoom","pin","retrace","resume","switch")),
                "mismatched destination")
        for key in ("resume", "switch"):
            t = trace[key]
            require(0 <= t["finalError"] <= 1.1 and math.isfinite(t["error"]) and t["error"] >= 0
                    and t["corrected"] == (t["error"] > 1.1) == (t["first"] < t["end"])
                    and t["start"] < t["first"] <= t["end"], "inexact return")
        require(all(o >= 0 and math.isfinite(o) for o in row["load"]), "invalid system load")
    return meta, data


def load(root):
    schedule = json.loads((root / "schedule.json").read_text())
    count = schedule["trials"]
    require(schedule["order"] and len(schedule["order"]) % 2 == 0, "incomplete schedule")
    require(count >= 8 and count % 8 == 0, "unbalanced workload")
    blocks, checksums, caches = {}, {}, set()
    installed = {}
    common, previous = None, 0
    first = schedule["order"][0][0]
    for i, (b, arm) in enumerate(schedule["order"]):
        j = i//2
        expected = ("before","after")[(i%2) ^ (j%2) ^ ((j//4)%2)]
        require(b == first+j and arm == expected, "incorrect paired order")
        file = root / f"{arm}-{b:04d}.jsonl"
        meta, rows = read_block(file, b, count)
        checksums[file.name] = hashlib.sha256(file.read_bytes()).hexdigest()
        require(meta["driver"] == schedule["driver"] and meta["session"] == schedule["session"], "driver mismatch")
        desc = {k:meta[k] for k in ("driver","session","browser","node","host","chip","system","viewport","delays","fixtures")}
        if common is None:
            common = desc
        require(desc == common, f"changed conditions {file}")
        extensions = sorted(meta["installed"], key=lambda item: item["name"])
        require(all(item.get("version") for item in extensions), "missing extension version")
        require(installed.setdefault(arm, extensions) == extensions, f"changed extensions within {arm}")
        cache = meta["daemon"]["cache_dir"]
        require(cache not in caches, "reused cache")
        caches.add(cache)
        for record in rows:
            require(record["at"] > previous, "out of order or simultaneous runs")
            previous = record["at"]
        blocks.setdefault(b, {})[arm] = rows
    require(set(checksums) == {p.name for p in root.glob("*.jsonl")}, "unscheduled results")
    require(all(set(pair) == {"before","after"} for pair in blocks.values()), "unpaired block")
    return list(blocks.values()), common | {"installed": installed}, checksums


def timings(rows, p):
    return {name:percentile([r["ms"][name] for r in rows],p) for name in TASKS}


def reduction(before, after):
    # Equal weight for each task. A doubling cancels a halving.
    return 100 * (1 - statistics.geometric_mean(after[k]/before[k] for k in TASKS))


def groups(blocks):
    for arm in ("before","after"):
        yield [row for pair in blocks for row in pair[arm]]


def write_rows(path, rows):
    with path.open("w",newline="") as f:
        writer = csv.DictWriter(f, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)


def summarize(root, dest, resamples=2000):
    blocks, meta, hashes = load(root)
    before, after = groups(blocks)
    randomizer = random.Random(120040)
    distributions = {p:[] for p in (50,95)}
    for _ in range(resamples):
        a, b = groups(randomizer.choices(blocks,k=len(blocks)))
        for p in distributions:
            distributions[p].append(reduction(timings(a,p),timings(b,p)))
    stats = {"blocks":len(blocks), "journeys_per_build":len(before), "environment":meta,
             "estimates":{}, "sources":hashes, "resamples":resamples}
    details, by_case = [], []
    for p, distribution in distributions.items():
        x,y = timings(before,p),timings(after,p)
        saved = reduction(x,y)
        interval = [round(percentile(distribution,k),3) for k in (2.5,97.5)]
        stats["estimates"][p] = {"saved_pct":round(saved,3),"interval_pct":interval,
                                 "target_met":saved>=40, "clear_interval":interval[0]>=40}
        print(f'p{p}  {saved:.2f}% saved, paired block interval {interval}')
        for name, task in TASKS.items():
            row = {"key":name,"task":task,"percentile":p,"n":len(after),"before_ms":round(x[name],4),
                   "after_ms":round(y[name],4),"target_ms":round(x[name]*GOAL,4),
                   "saved_pct":round(100*(1-y[name]/x[name]),3),"met":y[name]<=GOAL*x[name]}
            details.append(row)
            print(f"{name:11} {x[name]:7.2f} -> {y[name]:7.2f}   {row['saved_pct']:6.1f}%")
        for case in (*DOCUMENTS,"public","signed","all"):
            def use(r):
                if case in DOCUMENTS:
                    return r["doc"] == case
                return case == "all" or r["gated"] == (case == "signed")
            a, b = ([r for r in rows if use(r)] for rows in (before,after))
            for name in (*TASKS,"total"):
                def quantile(rows):
                    return percentile([r["ms"][name] if name != "total" else sum(r["ms"].values())
                                       for r in rows],p)
                maximum, current = quantile(a),quantile(b)
                by_case.append({"group":case,"key":name,"percentile":p,"n":len(a),
                                "before_ms":round(maximum,4),"after_ms":round(current,4),
                                "saved_pct":round(100*(1-current/maximum),3)})
    records = []
    for arm, rows in zip(("before","after"),(before,after)):
        stats[arm] = {"load_median":statistics.median(r["load"][0] for r in rows),
                      "corrections":{k:sum(int(r["trace"][k]["corrected"]) for r in rows)
                                     for k in ("resume","switch")},
                      "cases":dict(Counter(r["doc"] for r in rows))}
        for r in rows:
            records.append({"build":arm, "block":r["block"],"trial":r["trial"],"doc":r["doc"],
                            "signed":r["gated"],"load":r["load"][0],
                            **{k:r["ms"][k] for k in TASKS},"total":round(sum(r["ms"].values()),3)})
    dest.mkdir(parents=True,exist_ok=False)
    write_rows(dest/"summary.csv",details)
    write_rows(dest/"groups.csv",by_case)
    write_rows(dest/"trials.csv",records)
    (dest/"comparison.json").write_text(json.dumps(stats,indent=2,sort_keys=True)+"\n")
    return stats


if __name__=="__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("results",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--enforce",action="store_true",help="also require 40%% at both percentiles and no corrections")
    args = parser.parse_args()
    summary = summarize(args.results,args.out)
    if args.enforce and (sum(summary["after"]["corrections"].values()) or
                         not all(t["target_met"] for t in summary["estimates"].values())):
        raise SystemExit("Reading task acceptance target missed.")
