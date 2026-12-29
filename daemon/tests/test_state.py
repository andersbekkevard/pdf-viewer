from __future__ import annotations

import asyncio
import json
import pathlib
import sys
import tempfile
import unittest

from fastapi import FastAPI, HTTPException

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import state
import state_routes

try:
    from fastapi.testclient import TestClient
except (ImportError, RuntimeError):  # httpx is not a daemon dependency
    TestClient = None

HASH = "19f1998aa6212b01"


class StateTestCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.original = state.DB_PATH
        state.DB_PATH = pathlib.Path(self.temp.name) / "state.db"

    def tearDown(self):
        state.DB_PATH = self.original
        self.temp.cleanup()


class PinsInheritanceTest(StateTestCase):
    def test_new_revision_keeps_page_but_not_an_old_layout_offset(self):
        original = {"page": 9, "anchor": {"page": 8, "x": .32, "y": .98}}
        state.put(HASH, "position", original, 100)
        state.inherit_local(HASH, "aabbccddeeff", 4)
        self.assertEqual(state.get_all("aabbccddeeff")["position"]["value"], {"page": 4})
        self.assertEqual(state.get_all(HASH)["position"]["value"], original)

    def test_new_revision_opens_at_the_same_height_of_a_page_it_still_has(self):
        original = {"page": 9, "anchor": {"page": 8, "x": .32, "y": .98}}
        state.put(HASH, "position", original, 100)
        state.inherit_local(HASH, "aabbccddeeff", 9)
        self.assertEqual(state.get_all("aabbccddeeff")["position"]["value"], original)

    def test_rewrite_clamps_pin_page_and_preserves_anchor_and_number(self):
        pins = [{"number": 3, "page": 9, "y": .42, "x": .1, "title": "Return", "ts": 100}]
        state.put(HASH, "pins", pins, 100)
        state.inherit_local(HASH, "aabbccddeeff", 4)
        pin = state.get_all("aabbccddeeff")["pins"]["value"][0]
        self.assertEqual(pin, dict(pins[0], page=4))
        state.inherit_local(HASH, "aabbccddeeff", 2)
        self.assertEqual(state.get_all("aabbccddeeff")["pins"]["value"][0]["page"], 4)


class PinsMergeTest(StateTestCase):
    @staticmethod
    def pin(id_, number=1, ts=100, **more):
        return {"id": id_, "number": number, "page": 1, "title": id_, "ts": ts, **more}

    def put(self, *pins, ts=100):
        return state.put(HASH, "pins", list(pins), ts)["value"]

    def test_two_tabs_that_each_dropped_a_pin_keep_both(self):
        for ts in (200, 100):  # later, and in the same millisecond
            with self.subTest(ts=ts):
                state.forget(HASH)
                self.put(self.pin("a"))
                merged = self.put(self.pin("b", ts=ts))
                self.assertEqual([(p["id"], p["number"]) for p in merged], [("a", 1), ("b", 2)])

    def test_a_removed_pin_stays_removed_for_a_tab_that_still_lists_it(self):
        old = {"number": 3, "page": 1, "ts": 50}  # from before ids: known by its ts
        self.put(old, self.pin("a"), self.pin("b", 2))
        self.put({"removed": "a", "ts": 300}, {"removed": 50, "ts": 300}, self.pin("b", 2))
        merged = self.put(old, self.pin("a"), self.pin("b", 2))
        self.assertEqual([p["id"] for p in merged if "number" in p], ["b"])

    def test_the_removals_forgotten_are_the_oldest_ones(self):
        # The pin dropped first is removed last.
        first = self.pin("p0", ts=1000)
        removals = [{"removed": f"p{i}", "ts": 9000 - i} for i in range(state.REMOVED_PINS + 1)]
        merged = state.merge_pins(state.merge_pins(removals, []), [first])
        self.assertEqual([p for p in merged if "number" in p], [])
        self.assertEqual(len(merged), state.REMOVED_PINS)

    def test_two_full_lists_and_every_removal_fit_together(self):
        text = "章" * 6000  # a section label as long as a paragraph
        for tab in "ab":
            self.put(*[self.pin(f"{tab}{i}", i + 1, title="😀" * 160, section="😀" * 160) for i in range(9)])
        self.put(*[{"removed": f"{i:010}", "ts": 1_800_000_000_000 + i} for i in range(state.REMOVED_PINS)])
        merged = self.put(self.pin("old", section=text[:9000]))
        self.assertEqual(len([p for p in merged if "number" in p]), 19)
        self.assertEqual({len(p["section"]) for p in merged if "number" in p}, {state.PIN_LABEL})

    def test_two_old_pins_with_a_paragraph_as_their_section_merge(self):
        merged = self.put(*[{"number": i, "page": 1, "section": "章" * 6000, "ts": i} for i in (1, 2)])
        self.assertEqual([len(p["section"]) for p in merged], [state.PIN_LABEL] * 2)

    def test_half_an_emoji_never_reaches_an_answer(self):
        self.put(self.pin("a", title="Intro \ud83d"))
        with state._connect() as conn:  # one stored before this was checked
            conn.execute("UPDATE state SET value = ?", (json.dumps([self.pin("a", title="Intro \ud83d")]),))
        for answer in (state.get_all(HASH)["pins"]["value"], self.put(self.pin("b"))):
            self.assertEqual(answer[0]["title"], "Intro \ufffd")
            json.dumps(answer, ensure_ascii=False).encode()

    def test_a_pin_sent_after_the_file_was_replaced_follows_to_the_new_versions(self):
        later, last = "aabbccddeeff", "ffeeddccbbaa"
        state.inherit_local(HASH, later, 9)
        state.inherit_local(later, last, 4)
        self.put(self.pin("late", page=8))
        self.assertEqual([state.get_all(h)["pins"]["value"][0]["page"] for h in (HASH, later, last)], [8, 8, 4])
        # The first version again: it leads, and nothing goes round in circles.
        state.inherit_local(last, HASH, 9)
        self.put(self.pin("now", 2))
        self.assertEqual(len(state.get_all(last)["pins"]["value"]), 1)

    def test_a_copy_of_the_old_version_keeps_its_own_pins(self):
        later = "aabbccddeeff"
        self.put(self.pin("a"))
        state.inherit_local(HASH, later, 9, superseded=False)
        self.put({"removed": "a", "ts": 300})
        self.assertEqual([p["id"] for p in state.get_all(later)["pins"]["value"]], ["a"])

    def test_a_middle_version_opened_on_its_own_leaves_the_chain(self):
        middle, last = "aabbccddeeff", "ffeeddccbbaa"
        state.inherit_local(HASH, middle, 9)
        state.inherit_local(middle, last, 4)
        state.inherit_local(None, middle, 9)
        self.put(self.pin("late", page=8))
        self.assertNotIn("pins", state.get_all(middle))
        self.assertEqual(state.get_all(last)["pins"]["value"][0]["page"], 4)

    def test_a_return_to_the_middle_version_is_where_the_first_one_leads(self):
        middle, last = "aabbccddeeff", "ffeeddccbbaa"
        state.inherit_local(HASH, middle, 9)
        state.inherit_local(middle, last, 4)
        state.inherit_local(last, middle, 9, superseded=False)  # a copy still shows the last one
        self.put(self.pin("late"))
        self.assertIn("pins", state.get_all(middle))
        self.assertNotIn("pins", state.get_all(last))

    def test_a_pin_without_a_number_a_name_or_a_time_is_refused(self):
        for bad in ({"page": 1, "ts": 1}, {"number": 1, "page": 1}, {"number": 0, "ts": 1}, {"removed": "a"},
                    {"id": "x" * 41, "number": 1, "ts": 1}, {"id": [], "number": 1, "ts": 1}, "1"):
            with self.subTest(bad), self.assertRaises(state.InvalidState):
                state.put(HASH, "pins", [bad], 1)


class HeldConnectionTest(StateTestCase):
    def test_a_save_does_not_end_with_a_write_back_of_the_whole_log(self):
        state.put(HASH, "zoom", 1, 1)
        log = pathlib.Path(str(state.DB_PATH) + "-wal")
        size = log.stat().st_size  # closing the last connection would delete it
        state.put(HASH, "zoom", 2, 2)
        self.assertGreaterEqual(log.stat().st_size, size)


class LastWriterWinsTest(StateTestCase):
    def test_empty_hash_has_no_state(self):
        self.assertEqual(state.get_all(HASH), {})

    def test_newer_write_replaces_older(self):
        state.put(HASH, "position", {"page": 3}, 100)
        row = state.put(HASH, "position", {"page": 5}, 200)
        self.assertEqual(row, {"value": {"page": 5}, "ts": 200})
        self.assertEqual(state.get_all(HASH)["position"], {"value": {"page": 5}, "ts": 200})

    def test_older_write_never_overwrites_newer(self):
        state.put(HASH, "zoom", "1.5", 200)
        row = state.put(HASH, "zoom", "auto", 100)
        self.assertEqual(row, {"value": "1.5", "ts": 200})
        self.assertEqual(state.get_all(HASH)["zoom"]["value"], "1.5")

    def test_equal_ts_keeps_stored_value(self):
        state.put(HASH, "zoom", "1.5", 200)
        self.assertEqual(state.put(HASH, "zoom", "2", 200)["value"], "1.5")

    def test_keys_are_independent_and_forget_clears_hash(self):
        state.put(HASH, "position", {"page": 2}, 1)
        state.put(HASH, "zoom", "auto", 1)
        state.put("abcdef", "zoom", "2", 1)
        self.assertEqual(set(state.get_all(HASH)), {"position", "zoom"})
        self.assertEqual(state.forget(HASH), 2)
        self.assertEqual(state.get_all(HASH), {})
        self.assertEqual(state.get_all("abcdef")["zoom"]["value"], "2")


class MarksMergeTest(StateTestCase):
    def test_marks_merge_per_letter(self):
        state.put(HASH, "marks", {"a": {"page": 1, "label": "", "ts": 100}}, 100)
        row = state.put(HASH, "marks", {"b": {"page": 9, "label": "x", "ts": 150}}, 150)
        self.assertEqual(set(row["value"]), {"a", "b"})
        self.assertEqual(row["ts"], 150)

    def test_stale_letter_does_not_replace_newer_letter(self):
        state.put(HASH, "marks", {"a": {"page": 7, "ts": 300}}, 300)
        row = state.put(HASH, "marks", {"a": {"page": 2, "ts": 100}, "c": {"page": 4, "ts": 100}}, 100)
        self.assertEqual(row["value"]["a"]["page"], 7)
        self.assertEqual(row["value"]["c"]["page"], 4)
        self.assertEqual(row["ts"], 300)

    def test_tombstone_blocks_stale_resurrection(self):
        state.put(HASH, "marks", {"a": {"page": 7, "ts": 100}}, 100)
        state.put(HASH, "marks", {"a": {"deleted": True, "ts": 200}}, 200)
        row = state.put(HASH, "marks", {"a": {"page": 7, "ts": 100}}, 250)
        self.assertEqual(row["value"]["a"], {"deleted": True, "ts": 200})
        # A mark set after the deletion does win.
        row = state.put(HASH, "marks", {"a": {"page": 3, "ts": 300}}, 300)
        self.assertEqual(row["value"]["a"]["page"], 3)

    def test_mark_without_ts_takes_request_ts(self):
        row = state.put(HASH, "marks", {"a": {"page": 1}}, 42)
        self.assertEqual(row["value"]["a"]["ts"], 42)


class ValidationTest(StateTestCase):
    def test_rejects_bad_input(self):
        cases = [
            ("XYZ", "zoom", "1", 1),
            ("abc", "zoom", "1", 1),
            ("../../etc", "zoom", "1", 1),
            (HASH, "prefs", "1", 1),
            (HASH, "zoom", "1", -1),
            (HASH, "zoom", "1", "soon"),
            (HASH, "zoom", "1", True),
            (HASH, "zoom", "x" * (65 * 1024), 1),
            (HASH, "zoom", float("nan"), 1),
            (HASH, "marks", ["a"], 1),
            (HASH, "marks", {"ab": {"page": 1}}, 1),
            (HASH, "marks", {"a": 3}, 1),
        ]
        for case in cases:
            with self.subTest(case=case[:2]), self.assertRaises(state.InvalidState):
                state.put(*case)
        with self.assertRaises(state.InvalidState):
            state.get_all("nothex")
        self.assertEqual(state.get_all(HASH), {})


class _FakeRequest:
    def __init__(self, body: bytes):
        self._body = body

    async def body(self):
        return self._body


class RouteFunctionTest(StateTestCase):
    def put(self, key, body):
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        return asyncio.run(state_routes.put_state(HASH, key, _FakeRequest(raw)))

    def test_put_then_get(self):
        self.assertEqual(self.put("position", {"value": {"page": 5}, "ts": 10}),
                         {"value": {"page": 5}, "ts": 10})
        self.assertEqual(state_routes.get_state(HASH), {"position": {"value": {"page": 5}, "ts": 10}})

    def test_invalid_input_is_400(self):
        for key, body in [("zoom", b"not json"), ("zoom", {"value": 1}), ("nope", {"value": 1, "ts": 1})]:
            with self.subTest(body=body), self.assertRaises(HTTPException) as ctx:
                self.put(key, body)
            self.assertEqual(ctx.exception.status_code, 400)
        with self.assertRaises(HTTPException) as ctx:
            state_routes.get_state("nothex")
        self.assertEqual(ctx.exception.status_code, 400)
        with self.assertRaises(HTTPException) as ctx:
            state_routes.delete_state("nothex")
        self.assertEqual(ctx.exception.status_code, 400)

    def test_delete_clears_hash(self):
        self.put("zoom", {"value": "2", "ts": 1})
        self.assertEqual(state_routes.delete_state(HASH), {"deleted": 1})
        self.assertEqual(state_routes.get_state(HASH), {})


@unittest.skipIf(TestClient is None, "fastapi.testclient needs httpx")
class RouteHttpTest(StateTestCase):
    def test_round_trip(self):
        app = FastAPI()
        app.include_router(state_routes.router)
        client = TestClient(app)
        self.assertEqual(client.get(f"/entry/{HASH}/state").json(), {})
        r = client.put(f"/entry/{HASH}/state/zoom", json={"value": "2", "ts": 5})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(client.get(f"/entry/{HASH}/state").json()["zoom"]["value"], "2")
        self.assertEqual(client.put(f"/entry/{HASH}/state/zoom", json={"ts": 5}).status_code, 400)
        self.assertEqual(client.get("/entry/NOTHEX/state").status_code, 400)


if __name__ == "__main__":
    unittest.main()
