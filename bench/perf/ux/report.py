"""Make a self-contained chart from the results of compare.py."""
from html import escape
import json
from pathlib import Path
import sys

from compare import JOURNEYS


CSS = """
:root {
  color-scheme: light dark;
  --ink: var(--foreground, CanvasText);
  --note: color-mix(in srgb, var(--ink) 74%, transparent);
  --rule: var(--border, color-mix(in srgb, var(--ink) 16%, transparent));
  --hit: var(--success, light-dark(#007866,#6ed7b3));
  --miss: var(--warning, light-dark(#965200,#fac377));
}
body {margin:0; color:var(--ink); font:14px/1.45 var(--font-sans, system-ui, sans-serif);}
main {max-width:860px; margin-inline:auto; font-variant-numeric:tabular-nums;}
.head,.row {display:grid; grid-template-columns:minmax(155px,1.08fr) repeat(2,minmax(0,1fr));
  gap:0 24px; align-items:center; border-bottom:1px solid var(--rule);}
.head {padding:8px 0 10px; font-size:13px;}
.head strong {display:block; font-weight:600;}
.row {padding:10px 0;}
.name {font-weight:520; text-wrap:balance; line-height:1.3;}
.pair {display:flex; align-items:baseline; justify-content:space-between; gap:4px;}
.pair strong {font-weight:650;}
.pair b {color:var(--tone); font-size:13px; font-weight:600;}
.pair span {white-space:nowrap;}
.from, .caption, .meta, .head span, .goals {color:var(--note);}
.from {font-size:13px;}
.meta {font-size:12.5px; margin:11px 0 0;}
.hit {--tone:var(--hit);}
.miss {--tone:var(--miss);}
.track {position:relative; height:5px; background:var(--rule); border-radius:3px; margin:6px 0 3px;}
.track i {display:block; height:5px; background:var(--tone); border-radius:3px;}
.track::after, .tick {content:""; position:absolute; left:50%; top:-2px; width:1px; height:9px;
  background:var(--ink); box-shadow:0 0 0 1px var(--background,Canvas);}
.caption {display:flex; flex-wrap:wrap; gap:2px 12px; margin:0 0 7px; font-size:12.5px;}
.caption .tick {position:relative; display:inline-block; left:0; top:0; margin:0 4px;}
.key {text-decoration:underline; text-underline-offset:4px; text-decoration-thickness:2px;
  text-decoration-color:var(--tone);}
details {font-size:12.5px; padding-top:10px;}
summary {cursor:pointer; color:var(--ink); font-weight:530;}
table {width:100%; border-collapse:collapse; margin:8px 0;}
td,th {padding:6px 0; text-align:right; border-bottom:1px solid var(--rule);}
td:first-child,th:first-child {text-align:left;}
@media(max-width:605px) {
  .head,.row {grid-template-columns:repeat(2,minmax(0,1fr)); column-gap:17px;}
  .head div:first-child {display:none;}
  .row {padding:7px 0;}
  .name {grid-column:1/-1; margin-bottom:3px;}
  .pair, .from, .pair b {font-size:12px;}
  td,th {font-size:11px;}
}
@media(max-width:336px) {
  .pair {align-items:start; flex-direction:column; gap:0;}
}
"""


def cell(row):
    x, y, goal = (row[key + "_ms"] for key in ("before", "after", "target"))
    tone = "hit" if row["halved"] else "miss"
    cut = row["reduction_pct"]
    percent = f"{cut:.1f}%" if abs(cut - 50) >= 0.05 else f"{cut:.2f}%"
    title = (f"p{row['percentile']}, {x:g} to {y:g} ms. Target {goal:g} ms. "
             + ("Met." if row["halved"] else "Missed."))
    return (f'<div class="{tone}" title="{title}" role="img" aria-label="{title} {percent} reduction">'
            f'<div class="pair"><span><span class="from">{x:.1f} → </span><strong>{y:.1f}</strong></span>'
            f'<b>{percent}</b></div><div class="track"><i style="width:{max(0,min(cut,100))}%"></i></div></div>')


def render(data):
    rows = data["measurements"]
    meta = data["metadata"]
    labels = (
        "New local PDF", "Reopen at saved page", "New web PDF", "Text ready on every page",
        "Scroll half a screen", "Jump to page number", "Find text far ahead", "Zoom in once",
        "Finish four zoom steps", "Switch to previous PDF",
    )
    by_key = {(row["key"], row["percentile"]): row for row in rows}
    chart, bounds = [], []
    for key, name in zip(JOURNEYS, labels, strict=True):
        med, tail = (by_key[key, p] for p in (50, 95))
        chart.append(f'<div class="row"><span class="name">{name}</span>{cell(med)}{cell(tail)}</div>')
        for row in [med, tail]:
            interval = (f'{row["low_pct"]:g}–{row["high_pct"]:g}%' if row["low_pct"] is not None else "—")
            bounds.append(f'<tr><td>{name}</td><td>p{row["percentile"]}</td><td>{row["target_ms"]:g}</td>'
                          f'<td>{row["after_ms"]:g}</td><td>{interval}</td></tr>')
    n = data["trials_per_build"]
    host = escape(meta["host"].split(".")[0].title())
    chip = escape(meta["chip"])
    browser = escape(meta["browser"].split(".")[0])
    delays = meta["delays"]
    pattern = ("Immediate confirmation and first zoom." if data.get("immediate") else
               "Jumps and searches had 80 ms before Enter, switches 100 ms and the first zoom 210 ms.")
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PDF viewer on {host}, {data['hits']} of 20 times cut in half</title>
<style>{CSS}</style></head><body><main>
<div class="caption"><span>Before → after in milliseconds</span><span>Time saved</span>
<span><i class="tick"></i> 50% goal</span>
<span class="key hit">{data['hits']} met</span><span class="key miss">{len(rows)-data['hits']} missed</span></div>
<div class="head"><div><strong>{host}, {chip}</strong><span>{n} runs per build</span></div>
<div><strong>Median</strong><span>50th percentile</span></div>
<div><strong>Slow runs</strong><span>95th percentile</span></div></div>
{''.join(chart)}
<p class="meta">Headless Chrome {browser} with both extensions at double pixel density.
Four generated PDFs from 24 to 768 pages. Web opens used a {delays['rtt']} ms delay per request and
{delays['mbps']} megabits per second, half requiring sign-in. Each key action ends on a browser frame
with sharp pages. {pattern}</p>
<details><summary>Exact targets and uncertainty</summary>
<p class="goals">Target and measured times are in milliseconds. The last column gives the middle 95% of
estimated reductions from {data['resampled_blocks']:,} resamples of {data['blocks']} paired blocks.
Decisions use the unrounded measurements.</p>
<table><thead><tr><th>Action</th><th>Rank</th><th>Target</th><th>After</th><th>Time saved</th></tr></thead>
<tbody>{''.join(bounds)}</tbody></table></details></main></body></html>"""


if __name__ == "__main__":
    folder = Path(sys.argv[1])
    (folder / "index.html").write_text(render(json.loads((folder / "comparison.json").read_text())))
