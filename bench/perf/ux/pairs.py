"""Run matched blocks on the same host, without reusing a cache or a profile."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time


def main():
    parser = argparse.ArgumentParser()
    for arg in ("before", "before_vimium", "after", "after_vimium", "fixtures", "out"):
        parser.add_argument(arg, type=Path)
    parser.add_argument("--first", type=int, default=101)
    parser.add_argument("--blocks", type=int, default=32)
    parser.add_argument("--trials", type=int, default=8)
    parser.add_argument("--tasks", action="store_true", help="measure complete reading tasks")
    args = parser.parse_args()
    if args.trials < 8 or args.trials % 8 or args.blocks < 1:
        parser.error("use complete groups of eight journeys per block and at least one block")
    driver = Path(__file__).with_name("tasks.cjs" if args.tasks else "run.cjs").resolve()
    builds = {"before": (args.before, args.before_vimium), "after": (args.after, args.after_vimium)}
    args.out.mkdir(parents=True, exist_ok=False)
    order = []
    for i in range(args.blocks):
        block = args.first + i
        # Each fixture leads equally often on each arm within eight blocks.
        # Reverse the starting arm for the second group of four rotations.
        names = list(builds)
        if (i % 2) ^ ((i // 4) % 2):
            names.reverse()
        order.extend((block, name) for name in names)
    run = {"driver": hashlib.sha256(driver.read_bytes()).hexdigest(), "trials": args.trials,
           "session": hashlib.sha256(driver.with_name("session.cjs").read_bytes()).hexdigest(),
           "started": time.time(), "order": order}
    (args.out / "schedule.json").write_text(json.dumps(run, indent=2) + "\n")
    for block, name in order:
        target = args.out / f"{name}-{block:04d}.jsonl"
        print(f"{block} {name} load {os.getloadavg()[0]:.1f}", flush=True)
        with target.with_suffix(".log").open("x") as stream:
            subprocess.run(["node", driver, *builds[name], args.fixtures, target, str(block), str(args.trials)],
                           check=True, stdout=stream, stderr=subprocess.STDOUT)
        rows = [json.loads(line) for line in target.read_text().splitlines()]
        if len(rows) != args.trials + 1 or any("failed" in r for r in rows):
            raise RuntimeError(f"incomplete run in {target}")
    print(f"Complete, {args.blocks * args.trials} journeys per build.", flush=True)


if __name__ == "__main__":
    main()
