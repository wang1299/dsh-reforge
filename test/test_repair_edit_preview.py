"""Optional local Parso adapter contract. Run with python -m unittest discover -s test -p test_repair_edit_preview.py."""
import importlib.util
from pathlib import Path
import unittest

if importlib.util.find_spec("parso") is None:
    raise unittest.SkipTest("The optional repair edit preview requires parso==0.8.7")

spec = importlib.util.spec_from_file_location("repair_edit_preview", Path(__file__).resolve().parents[1] / "scripts" / "repair-edit-preview.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
preview = module.preview
before = "def put(records, key, callback):\n    records[key] = 1\n    callback(key)\n    return key"
after = "def put(records, key, callback):\n    callback(key)\n    records[key] = 1\n    return key"
target = "def finish(cache, keys, store):\n    for k in keys:\n        cache[k] = True\n        answer = store(k)\n    return cache\n"


class RepairPreviewTest(unittest.TestCase):
    def test_exact_move_on_renamed_nested_target(self):
        candidate = preview(before, after, target)
        self.assertEqual(candidate, target.replace("cache[k] = True\n        answer = store(k)", "answer = store(k)\n        cache[k] = True"))
        self.assertIsNone(preview(before, after, candidate))

    def test_historical_change_must_be_exact(self):
        self.assertIsNone(preview(before, after.replace("return key", "return 0"), target))
        self.assertIsNone(preview(before, before, target))
        self.assertIsNone(preview(before, after, "def incomplete("))

    def test_ambiguous_or_dependent_sites_abstain(self):
        block = "        cache[k] = True\n        answer = store(k)\n"
        for text in (target.replace(block, block * 2), target.replace("store(k)", "store(cache)"),
                     target.replace("cache[k] = True", "cache[k] = answer"), target.replace("store(k)", "store(k) # preserve me"),
                     target.replace("store(k)", "other(k)"), target.replace("cache[k] = True", "cache[k] = read()")):
            with self.subTest(text=text):
                self.assertIsNone(preview(before, after, text))
