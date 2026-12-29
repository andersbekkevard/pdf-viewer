"""Per-document viewer state — SQLite store keyed by cache-entry hash.

The overlay keeps a document's reading position, marks and zoom here so
they follow the document across browser origins (localhost vs 127.0.0.1)
and browser profiles. localStorage stays the synchronous first-paint
copy; this store is the shared one (docs/cache.md, "Per-document state").

One row per (hash, key) holding a JSON value and an updated-at timestamp in
ms. Writes are last-writer-wins by that timestamp: an older ts never
overwrites a newer one. `marks` merges per letter by each mark's own ts, and
a cleared mark is kept as a tombstone `{"deleted": true, "ts": ...}` so a
stale client cannot resurrect it. `pins` merge one by one (merge_pins), so
two tabs can both drop and remove some.

The path defaults to `<cache>/state.db` and can be overridden with
PDFV_STATE_DB (tests and scratch daemons use a temp file).
"""
from __future__ import annotations

import contextlib
import itertools
import json
import os
import pathlib
import re
import sqlite3
import threading
import time
from typing import Any, Iterator

DB_PATH = pathlib.Path(
    os.environ.get("PDFV_STATE_DB")
    or pathlib.Path.home() / ".cache" / "pdf_viewer" / "state.db"
)

KEYS = ("position", "marks", "zoom", "pins", "outline")
MAX_VALUE_BYTES = 64 * 1024
REMOVED_PINS = 500  # as in assets/overlay-state.js
PIN_LABEL = 160  # as in assets/overlay-pins.js
_HASH_RE = re.compile(r"^[a-f0-9]{6,32}$")
_LETTER_RE = re.compile(r"^[a-z]$")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS state (
    hash  TEXT    NOT NULL,
    key   TEXT    NOT NULL,
    value TEXT    NOT NULL,
    ts    INTEGER NOT NULL,
    PRIMARY KEY (hash, key)
);
CREATE TABLE IF NOT EXISTS replaced (
    hash TEXT    PRIMARY KEY,
    next TEXT    NOT NULL,
    pages INTEGER NOT NULL,
    at   REAL    NOT NULL
);
"""
# A tab of the replaced version may still hold a pin it has not sent.
LATE_WRITE_SEC = 600



class InvalidState(ValueError):
    """Rejected input; the HTTP adapter maps it to 400."""


_held: tuple[pathlib.Path, sqlite3.Connection] | None = None
_held_lock = threading.Lock()


def _open(path: pathlib.Path, **options) -> sqlite3.Connection:
    conn = sqlite3.connect(path, isolation_level=None, **options)
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.executescript(_SCHEMA)
    except BaseException:
        conn.close()
        raise
    return conn


def _hold(path: pathlib.Path) -> None:
    """Keep one idle connection open for as long as the daemon runs.

    Closing the last connection writes SQLite's log back into the database and
    waits for the disk: seconds on a busy machine, for each scroll position."""
    global _held
    with _held_lock:
        if _held is not None and _held[0] == path:
            return
        conn = _open(path, check_same_thread=False)
        if _held is not None:
            _held[1].close()
        _held = path, conn


@contextlib.contextmanager
def _connect() -> Iterator[sqlite3.Connection]:
    """An autocommit connection with the schema ensured, closed on exit."""
    path = pathlib.Path(DB_PATH)
    path.parent.mkdir(parents=True, exist_ok=True)
    _hold(path)
    conn = _open(path)
    try:
        yield conn
    finally:
        conn.close()


def _check_hash(hash_: str) -> None:
    if not isinstance(hash_, str) or not _HASH_RE.match(hash_):
        raise InvalidState("invalid hash")


def _check_ts(ts: Any) -> int:
    if isinstance(ts, bool) or not isinstance(ts, (int, float)) or ts != ts or ts < 0:
        raise InvalidState("ts must be a non-negative number of ms")
    return int(ts)


def _check_marks(value: Any) -> dict:
    if not isinstance(value, dict):
        raise InvalidState("marks must be an object of letter -> mark")
    for letter, mark in value.items():
        if not _LETTER_RE.match(letter) or not isinstance(mark, dict):
            raise InvalidState("marks must be an object of letter -> mark")
        if "ts" in mark:
            _check_ts(mark["ts"])
    return value


def _mark_ts(mark: dict) -> int:
    ts = mark.get("ts")
    return int(ts) if isinstance(ts, (int, float)) and not isinstance(ts, bool) else 0


def merge_marks(stored: dict, incoming: dict, default_ts: int) -> dict:
    """Per-letter last-writer-wins; a tie keeps the stored mark."""
    out = dict(stored)
    for letter, mark in incoming.items():
        mark = dict(mark)
        if "ts" not in mark:
            mark["ts"] = default_ts
        current = out.get(letter)
        if current is None or _mark_ts(mark) > _mark_ts(current):
            out[letter] = mark
    return out


def _number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _check_pins(value: Any) -> list:
    if not isinstance(value, list):
        raise InvalidState("pins must be a list")
    for pin in value:
        if not isinstance(pin, dict):
            raise InvalidState("pins must be a list of objects")
        name = pin.get("removed", pin.get("id", pin.get("ts")))
        if not _number(name) and not (isinstance(name, str) and 0 < len(name) <= 40):
            raise InvalidState("a pin needs an id")
        if "removed" not in pin and (not _number(pin.get("number")) or pin["number"] < 1):
            raise InvalidState("a pin needs a number from 1")
        _check_ts(pin.get("ts"))
    return value


def _whole(value: Any) -> Any:
    """Half an emoji (a label cut between its two UTF-16 units) becomes U+FFFD:
    no answer that contains one can be sent."""
    text = json.dumps(value, ensure_ascii=False)
    try:
        text.encode()
    except UnicodeEncodeError:
        return json.loads(text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace"))
    return value


def _pin_id(pin: dict) -> Any:
    """Pins from before ids are known by the moment they were dropped."""
    return pin.get("id") or pin.get("ts")


def _shorter(pin: dict) -> dict:
    """Pins from before the limit could carry a whole paragraph as their section."""
    long = {key: pin[key][:PIN_LABEL] for key in ("title", "section")
            if isinstance(pin.get(key), str) and len(pin[key]) > PIN_LABEL}
    return {**pin, **long} if long else pin


def merge_pins(stored: list, incoming: list) -> list:
    """Every pin of both lists that neither has removed, in the order dropped.

    A removed pin stays behind as {"removed": id, "ts": when}. Stored pins keep
    their numbers; an incoming one whose number is taken gets the lowest free
    one. The overlay merges by the same rule (mergePins in
    assets/overlay-state.js)."""
    entries = [pin for pin in [*stored, *incoming] if isinstance(pin, dict) and _number(pin.get("ts"))]
    removed: dict[Any, dict] = {}
    for pin in entries:
        name = pin.get("removed")
        if name and not (name in removed and removed[name]["ts"] <= pin["ts"]):
            removed[name] = pin
    pins: dict[Any, dict] = {}
    taken: set[float] = set()
    for pin in entries:
        name, number = _pin_id(pin), pin.get("number")
        if pin.get("removed") or not _number(number) or number < 1 or name in removed or name in pins:
            continue
        pin = _shorter(pin)
        if number in taken:
            number = next(n for n in itertools.count(1) if n not in taken)
            pin = {**pin, "number": number}
        taken.add(number)
        pins[name] = pin
    return (sorted(pins.values(), key=lambda pin: (pin["ts"], str(_pin_id(pin))))
            + sorted(removed.values(), key=lambda pin: (pin["ts"], str(pin["removed"])))[-REMOVED_PINS:])


def get_all(hash_: str) -> dict[str, dict]:
    """{key: {"value": ..., "ts": ms}} for every stored key of a hash."""
    _check_hash(hash_)
    with _connect() as conn:
        rows = conn.execute(
            "SELECT key, value, ts FROM state WHERE hash = ?", (hash_,)
        ).fetchall()
    return {key: {"value": _whole(json.loads(value)), "ts": ts} for key, value, ts in rows}


def positions() -> dict[str, tuple[int, int]]:
    """hash -> (saved page, ts in ms) for every document with a position.

    One query for the whole store, so the library can show where each
    document was left without a request per row. Never raises.
    """
    out: dict[str, tuple[int, int]] = {}
    try:
        with _connect() as conn:
            rows = conn.execute("SELECT hash, value, ts FROM state WHERE key = 'position'").fetchall()
    except sqlite3.Error:
        return out
    for hash_, encoded, ts in rows:
        try:
            page = json.loads(encoded).get("page")
        except (ValueError, AttributeError):
            continue
        if isinstance(page, (int, float)) and not isinstance(page, bool) and page >= 1:
            out[hash_] = (int(page), int(ts))
    return out


def put(hash_: str, key: str, value: Any, ts: Any) -> dict:
    """Store a value unless a newer one exists; return the stored row."""
    _check_hash(hash_)
    if key not in KEYS:
        raise InvalidState(f"unknown key {key!r}")
    ts = _check_ts(ts)
    try:
        value = _whole(value)
        if key == "marks":
            _check_marks(value)
        elif key == "pins":
            value = [_shorter(pin) for pin in _check_pins(value)]
        _encode(value)
    except InvalidState:
        raise
    except (TypeError, ValueError) as error:
        raise InvalidState("value must be JSON") from error

    with _connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            result = _merge(conn, hash_, key, value, ts)
            if key in ("marks", "pins"):
                for later, pages in _versions_after(conn, hash_):
                    _merge(conn, later, key, _clamped(key, value, pages), ts)
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    return result


def _encode(value: Any) -> str:
    encoded = json.dumps(value, separators=(",", ":"), allow_nan=False, ensure_ascii=False)
    if len(encoded.encode()) > MAX_VALUE_BYTES:
        raise InvalidState("value too large")
    return encoded


def _merge(conn: sqlite3.Connection, hash_: str, key: str, value: Any, ts: int) -> dict:
    """Fold one value into the stored row, inside the caller's transaction."""
    row = conn.execute("SELECT value, ts FROM state WHERE hash = ? AND key = ?", (hash_, key)).fetchone()
    stored = json.loads(row[0]) if row else None
    if key in ("marks", "pins"):
        if key == "marks":
            merged = merge_marks(_whole(stored) or {}, value, ts)
            times = [_mark_ts(mark) for mark in merged.values()]
        else:
            merged = merge_pins(_whole(stored) if isinstance(stored, list) else [], value)
            times = []
        new_ts = max([ts, row[1] if row else 0] + times)
        if row is None or merged != stored or new_ts != row[1]:
            _write(conn, hash_, key, _encode(merged), new_ts)
        return {"value": merged, "ts": new_ts}
    if row is not None and row[1] >= ts:
        return {"value": _whole(stored), "ts": row[1]}
    _write(conn, hash_, key, _encode(value), ts)
    return {"value": value, "ts": ts}


def _versions_after(conn: sqlite3.Connection, hash_: str) -> list[tuple[str, int]]:
    """The versions that lately took this one's place, with their page counts."""
    found: dict[str, int] = {}
    while row := conn.execute("SELECT next, pages FROM replaced WHERE hash = ? AND at > ?",
                              (hash_, time.time() - LATE_WRITE_SEC)).fetchone():
        hash_, pages = row
        if hash_ in found:
            break
        found[hash_] = pages
    return list(found.items())


def _clamped(key: str, value: Any, pages: int) -> Any:
    """The value for a version with this many pages; the given one is not changed."""
    def clamp(mark):
        if isinstance(mark, dict) and isinstance(mark.get("page"), (int, float)):
            return {**mark, "page": max(1, min(pages, mark["page"]))}
        return mark
    if key == "position":
        moved = clamp(value)
        # A rebuild mostly moves a few lines, so the tab stays at the same
        # height, unless that page is gone.
        if isinstance(moved, dict) and moved.get("page") != value.get("page"):
            moved.pop("anchor", None)
        return moved
    if key == "marks" and isinstance(value, dict):
        return {letter: clamp(mark) for letter, mark in value.items()}
    if key == "pins" and isinstance(value, list):
        return [clamp(pin) for pin in value]
    return value


def _write(conn: sqlite3.Connection, hash_: str, key: str, encoded: str, ts: int) -> None:
    conn.execute(
        "INSERT INTO state(hash, key, value, ts) VALUES(?, ?, ?, ?) "
        "ON CONFLICT(hash, key) DO UPDATE SET value = excluded.value, ts = excluded.ts",
        (hash_, key, encoded, ts),
    )


def forget(hash_: str) -> int:
    """Delete every state row for a hash. Returns rows deleted; never raises."""
    try:
        with _connect() as conn:
            cur = conn.execute("DELETE FROM state WHERE hash = ?", (hash_,))
            return cur.rowcount or 0
    except sqlite3.Error:
        return 0


def inherit_local(previous: str | None, current: str, pages: int, *, copy: bool = True,
                  superseded: bool = True) -> None:
    """A local file opened as `current`, and was `previous` until now.

    `copy`: hand the state over. Keep page numbers, clamp removals, and never
    replace state already belonging to the target content hash.
    `superseded`: `current` is the previous version's successor and nothing else
    shows that one, so marks and pins that one of its tabs still sends in the
    next minutes follow (put). A copy of the file under another name keeps its
    own state, and so does a document that was here before. The caller decides
    both while it holds the catalog's lock; nothing here may ask for that."""
    with _connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            now = time.time()
            conn.execute("DELETE FROM replaced WHERE at <= ?", (now - LATE_WRITE_SEC,))
            # `current` is shown again, so it leads nowhere. What led through it
            # goes on to where it led, unless this file itself has come back to it.
            after = _versions_after(conn, current)
            if after and previous not in dict(after):
                conn.execute("UPDATE replaced SET next = ?, pages = ? WHERE next = ?", (*after[0], current))
            conn.execute("DELETE FROM replaced WHERE hash = ?", (current,))
            if previous and superseded:
                conn.execute("INSERT OR REPLACE INTO replaced(hash, next, pages, at) VALUES(?, ?, ?, ?)",
                             (previous, current, pages, now))
            if previous and copy and not conn.execute("SELECT 1 FROM state WHERE hash=?", (current,)).fetchone():
                for key, encoded, ts in conn.execute("SELECT key,value,ts FROM state WHERE hash=?", (previous,)).fetchall():
                    _write(conn, current, key, _encode(_clamped(key, _whole(json.loads(encoded)), pages)), ts)
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
