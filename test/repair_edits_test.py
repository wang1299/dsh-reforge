"""Real LibCST operator checks. Run with Python 3.10 after installing the research requirements."""
import ast
from pathlib import Path
import runpy
import unittest

worker = Path(__file__).resolve().parents[1] / "scripts" / "repair-edits.py"
edits = runpy.run_path(str(worker))["proposals"]


class EditTests(unittest.TestCase):
    def test_preserve_comments_and_signature(self):
        text = "def repair(rows, uid, persist):\n    persist(uid)  # emit\n    rows[uid]=1  # remember\n"
        changes = edits(text)
        swapped = next(v["code"] for v in changes if v["action"] == "swap_adjacent")
        self.assertEqual(swapped, "def repair(rows, uid, persist):\n    rows[uid]=1  # remember\n    persist(uid)  # emit\n")
        for value in changes:
            self.assertIn("# emit", value["code"])
            self.assertIn("# remember", value["code"])

    def test_distinct_bounded_operators_never_execute_source(self):
        text = "def repair(book, name, persist):\n    persist(name)\n    book[name]=True\n"
        v = edits(text)
        self.assertEqual([x["action"] for x in v], [
            "swap_adjacent", "capture_result", "guard_on_result", "temporary_mark", "cleanup_finally"])
        self.assertEqual(len({ast.dump(ast.parse(x["code"])) for x in v}), 5)
        self.assertIn("book[name]=persist(name)", v[1]["code"])
        self.assertIn("finally:", v[4]["code"])
        self.assertEqual(v, edits(text))

    def test_no_hoisting_across_a_definition(self):
        self.assertEqual(edits("def repair(a, persist):\n    value=a\n    persist(value)\n"), [])
        self.assertEqual(edits("def repair(records):\n    return records\n"), [])
        with self.assertRaises(ValueError):
            edits("def repair(a):\n    pass\n\nrepair(1)\n")

    def test_nested_loop_names_and_collisions(self):
        text = "def repair(log, items, persist):\n    for item in items:\n        persist(item)\n        log[item]=1\n"
        results = edits(text)
        self.assertIn("if item not in log:", results[0]["code"])
        self.assertLessEqual(len(results), 5)
        conflicting = text.replace("items", "seen_keys")
        self.assertNotIn("batch_distinct", [e["action"] for e in edits(conflicting)])


if __name__ == "__main__":
    unittest.main()
