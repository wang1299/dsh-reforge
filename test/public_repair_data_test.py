"""Adapter tests use only tiny inline fixtures, no public data or ML imports."""
from pathlib import Path
import runpy
import sys
import unittest


data = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/public-repair-data.py"))


class PublicFixtureTest(unittest.TestCase):
    def test_literal_equality_required_for_entire_suite(self):
        check = "def check(f):\n    assert f([1, 2], 'a') == (3, True)\n"
        self.assertEqual(data["human_suite"](check + "check(f)", "f"), [([[1, 2], 'a'], (3, True))])
        for line in ("assert f(1) == 2+1", "assert g(1) == 2", "assert f(1) != 0",
                     "assert f(thing()) == 1", "print('x')", "return"):
            with self.subTest(line=line), self.assertRaises(data["Exclude"]):
                data["human_suite"](check + "    " + line + "\ncheck(f)", "f")

    def test_normalization_drops_type_hints_and_docstring(self):
        src = 'from typing import List\ndef f(x: List[int]) -> int:\n    """hello"""\n    return x[0]'
        self.assertEqual(data["function"](src, "f"), ("def f(x):\n    return x[0]\n", "x"))
        with self.assertRaises(data["Exclude"]):
            data["function"]("import sys\n" + src, "f")

    def test_require_distinct_cases_and_qualify_both_implementations(self):
        wrong, right = "def f(x): return abs(x)", "def f(x): return x"
        pairs = [([0], 0), ([-1], -1), ([0], 0), ([1], 1)]

        def prepare(before, after, examples):
            return data["prepare"](sys.executable, "fixture", ("f", before, after, "Identity", examples))

        with self.assertRaisesRegex(data["Exclude"], "test_size"):
            prepare(wrong, right, pairs[:3])
        with self.assertRaisesRegex(data["Exclude"], "ambiguous_expected"):
            prepare(wrong, right, pairs + [([0], 1)])
        with self.assertRaisesRegex(data["Exclude"], "not_reproduced"):
            prepare(right, right, pairs)
        with self.assertRaisesRegex(data["Exclude"], "reference_failed"):
            prepare(right, wrong, pairs)
        selected = prepare(wrong, right, pairs)
        self.assertEqual(selected["online"], [1, 0])
        self.assertEqual(selected["original"], ["pass", "mismatch", "pass"])
        self.assertNotIn("reference", selected)


if __name__ == "__main__":
    data["WORK"].mkdir(parents=True, exist_ok=True)
    unittest.main()
