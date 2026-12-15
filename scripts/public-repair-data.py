"""Materialize a deterministic local external pilot. Only read pinned bytes, never run a downloaded script."""
import argparse
import ast
from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT / ".probe-work" / "public-repair"
QUIX = "4257f44b0ff1181dedaedee6a447e133219fcebf"
HEP = "9a41762f73a8cb23bb5811b73d5aab164efcf378"
FILES = {
    "quixbugs.zip": (f"https://codeload.github.com/jkoppel/QuixBugs/zip/{QUIX}",
                     "0926648bc8bb4a027428785c5fbb8e36acae4555e4beec181934859d53298c62"),
    "humanevalpack.parquet": (f"https://huggingface.co/datasets/bigcode/humanevalpack/resolve/{HEP}/python/test-00000-of-00001.parquet",
                              "ed5f15d789156e21222bfcd556c425a39042355c84ae1e8b058abd6a3d7f8075")
}


class Exclude(Exception):
    pass


def require(value, why):
    if not value:
        raise Exclude(why)


def fingerprint(s):
    return sha256(s.encode()).hexdigest()


def checked_file(name, download):
    path = WORK / name
    url, expected = FILES[name]
    if not path.exists() and download:
        from urllib.request import urlopen
        import ssl
        with urlopen(url, timeout=90, context=ssl.create_default_context()) as stream:
            contents = stream.read(4 * 1024 * 1024)
        if sha256(contents).hexdigest() != expected:
            raise ValueError("Unexpected download digest")
        with path.open("xb") as f:
            f.write(contents)
    if path.resolve() != path or not path.is_file() or path.stat().st_size > 4 * 1024 * 1024 or sha256(path.read_bytes()).hexdigest() != expected:
        raise ValueError("Missing or changed benchmark input")
    return path


def function(source, name):
    tree = ast.parse(source)
    defs = []
    for n in tree.body:
        if isinstance(n, ast.FunctionDef):
            defs.append(n)
        elif isinstance(n, ast.ImportFrom) and n.module == "typing":
            continue
        elif not (isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant) and isinstance(n.value.value, str)):
            raise Exclude("dependencies")
    require(len(defs) == 1 and defs[0].name == name, "not_single_function")
    fn = defs[0]
    fn.returns = None
    for arg in fn.args.args:
        arg.annotation = None
    if ast.get_docstring(fn) is not None:
        fn.body.pop(0)
    require(fn.body and not fn.decorator_list and not fn.args.defaults, "signature")
    return ast.unparse(fn) + "\n", ast.unparse(fn.args)


def human_suite(source, name):
    body = ast.parse(source).body
    require(len(body) == 2 and isinstance(body[0], ast.FunctionDef) and body[0].name == "check"
            and not body[0].decorator_list and ast.unparse(body[0].args) == name
            and ast.unparse(body[1]) == "check(" + name + ")", "test_shape")
    pairs = []
    for stmt in body[0].body:
        require(isinstance(stmt, ast.Assert) and isinstance(stmt.test, ast.Compare)
                and len(stmt.test.ops) == 1 and isinstance(stmt.test.ops[0], ast.Eq), "test_shape")
        call = stmt.test.left
        require(isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id == name and not call.keywords, "test_shape")
        try:
            pairs.append(([ast.literal_eval(v) for v in call.args], ast.literal_eval(stmt.test.comparators[0])))
        except (ValueError, TypeError):
            raise Exclude("nonliteral_assertion") from None
    return pairs


def quix_item(z, name):
    def read(path):
        return z.read("QuixBugs-" + QUIX + "/" + path).decode("utf8")
    require(name + ".json" in json_names(z), "no_json_fixture")
    tests = read("python_testcases/test_" + name + ".py")
    assertions = [ast.unparse(node) for node in ast.walk(ast.parse(tests)) if isinstance(node, ast.Assert)]
    require(assertions == ["assert " + name + "(*input_data) == expected"], "special_comparator")
    before = read("python_programs/" + name + ".py")
    reference = read("correct_python_programs/" + name + ".py")
    comments = [s.value.value for s in ast.parse(before).body
                if isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant) and isinstance(s.value.value, str)]
    goal = "\n".join(comments).strip() or name.replace("_", " ")
    return name, before, reference, goal, [json.loads(line) for line in read("json_testcases/" + name + ".json").splitlines() if line.strip()]


def json_names(z):
    return {p.split("/")[-1] for p in z.namelist() if "/json_testcases/" in p and p.endswith(".json")}


def human_item(row):
    require(not row["test_setup"] and not row["import"], "dependencies")
    return (row["entry_point"], row["declaration"] + row["buggy_solution"],
            row["declaration"] + row["canonical_solution"], row["docstring"], human_suite(row["test"], row["entry_point"]))


def evaluate(python, code, name, signature, tests):
    request = json.dumps(dict(code=code, name=name, signature=signature, tests=tests)).encode()
    env = {key: os.environ[key] for key in ("SystemRoot", "WINDIR", "PATH") if key in os.environ}
    raw = subprocess.run([python, "-I", "-B", "-S", str(ROOT / "scripts/public-repair-worker.py")],
                         input=request, timeout=16, env=env, cwd=WORK, check=True, capture_output=True)
    reply = json.loads(raw.stdout)
    if reply["limits"] not in ("windows-job", "linux-rlimit"):
        raise RuntimeError("Missing limits")
    require(reply["status"] == "graded", "restricted_syntax")
    return reply["outcomes"]


def prepare(python, task, data):
    name, wrong, right, prompt, pairs = data
    before, signature = function(wrong, name)
    reference, expected = function(right, name)
    require(expected == signature, "signature")
    require(len(before.encode()) <= 1024 and len(reference.encode()) <= 4096 and 0 < len(prompt.strip()) <= 1500, "size")
    cases = {}
    for args, value in pairs:
        require(isinstance(args, list), "test_shape")
        key = repr(args)
        if key in cases:
            require(cases[key] == repr((args, value)), "ambiguous_expected")
        cases[key] = repr((args, value))
    tests = list(cases.values())
    require(3 <= len(tests) <= 256 and len(json.dumps(tests)) <= 180000, "test_size")
    after = evaluate(python, reference, name, signature, tests)
    require(all(r == "pass" for r in after), "reference_failed")
    base = evaluate(python, before, name, signature, tests)
    failed = [i for i,r in enumerate(base) if r != "pass"]
    require(failed, "not_reproduced")
    passing = [i for i,r in enumerate(base) if r == "pass"]
    online = [failed[0], (passing or failed[1:])[0]]
    return dict(id=task, name=name, signature=signature, prompt=prompt.strip(), before=before,
                tests=tests, online=online, original=base, referenceHash=fingerprint(reference))


def prepare_all(python, download=False):
    import pyarrow.parquet as pq
    rows = pq.read_table(checked_file("humanevalpack.parquet", download)).to_pylist()
    result = {"version": 1, "sources": [QUIX, HEP], "inventory": {}, "cases": []}
    with ZipFile(checked_file("quixbugs.zip", download)) as z:
        programs = {p.split("/")[-1][5:-3] for p in z.namelist() if "/python_testcases/test_" in p and p.endswith(".py")}
        tasks = {
            "quixbugs": {"quixbugs-" + n: (lambda n=n: quix_item(z, n)) for n in programs},
            "humanevalfix": {"humanevalfix-" + row["task_id"].split("/")[-1]: (lambda r=row: human_item(r)) for row in rows},
        }
        if len(programs) != 40 or len(tasks["humanevalfix"]) != 164:
            raise ValueError("Changed benchmark inventory")
        for dataset, group in tasks.items():
            skipped = Counter()
            qualified = []
            for task in sorted(group, key=lambda s: fingerprint("reforge-public-v1:" + s)):
                try:
                    qualified.append(prepare(python, task, group[task]()))
                except Exclude as error:
                    skipped[str(error)] += 1
                except SyntaxError:
                    skipped["parse"] += 1
            if len(qualified) < 10:
                raise ValueError("Insufficient qualifying cases for " + dataset + ": " + str(skipped))
            result["inventory"][dataset] = {"total": len(group), "eligible": len(qualified), "excluded": dict(sorted(skipped.items()))}
            result["cases"].extend(qualified[:10])
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--download", action="store_true")
    args = parser.parse_args()
    WORK.mkdir(exist_ok=True, parents=True)
    if WORK.resolve() != WORK:
        raise ValueError("Expected an owned workspace")
    data = prepare_all(os.environ["EVOLVE_PYTHON"], args.download)
    body = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
    path = WORK / (sha256(body).hexdigest() + ".json")
    if path.resolve() != path or path.is_symlink():
        raise ValueError("Expected a local prepared file")
    if not path.exists():
        with path.open("xb") as f:
            f.write(body)
    if path.read_bytes() != body:
        raise ValueError("Changed prepared data")
    print(json.dumps({"inventory": data["inventory"], "selected": [r["id"] for r in data["cases"]], "file": path.name}))
