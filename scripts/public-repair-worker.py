"""Bounded local evaluation of approved scalar/list algorithms. Never execute benchmark test source."""
import ast
import builtins
import json
from pathlib import Path
import runpy
import sys

BUILTINS = frozenset(("abs all any bool chr dict enumerate float int isinstance len list max min ord range "
                      "reversed round set sorted str sum tuple zip").split())
METHODS = frozenset(("append clear copy count endswith extend find get index insert isalpha isdigit islower isupper "
                    "items join keys lower pop remove replace reverse sort split startswith strip upper values add discard").split())
NODES = frozenset(("Module FunctionDef arguments arg Return Assign AugAssign Expr If For While Break Continue Pass "
                   "Name Load Store Constant List Tuple Set Dict BinOp UnaryOp BoolOp IfExp Subscript Slice Call Attribute "
                   "Compare comprehension ListComp DictComp SetComp GeneratorExp keyword "
                   "Add Sub Mult FloorDiv Div Mod LShift RShift BitOr BitXor BitAnd And Or Not Invert UAdd USub Eq NotEq "
                   "Lt LtE Gt GtE Is IsNot In NotIn").split())


class Rejected(Exception):
    pass


class Limit(Exception):
    pass


def validate(code, name, signature):
    if len(code.encode()) > 4096 or not name.isidentifier() or name.startswith("_") or name in BUILTINS:
        raise Rejected()
    try:
        tree = ast.parse(code)
    except (SyntaxError, ValueError, RecursionError):
        raise Rejected() from None
    if len(tree.body) != 1 or not isinstance(tree.body[0], ast.FunctionDef):
        raise Rejected()
    fn = tree.body[0]
    if (fn.name != name or fn.decorator_list or fn.returns or fn.args.vararg or fn.args.kwarg or
            fn.args.kwonlyargs or fn.args.defaults or fn.args.posonlyargs or
            ast.unparse(fn.args) != signature or any(a.annotation for a in fn.args.args)):
        raise Rejected()
    nodes = list(ast.walk(tree))
    if len(nodes) > 450:
        raise Rejected()
    for n in nodes:
        if type(n).__name__ not in NODES or (isinstance(n, ast.FunctionDef) and n is not fn):
            raise Rejected()
        if isinstance(n, ast.Name) and (n.id.startswith("__") or isinstance(n.ctx, ast.Store) and n.id in BUILTINS):
            raise Rejected()
        if isinstance(n, ast.Attribute) and (n.attr not in METHODS or not isinstance(n.ctx, ast.Load)):
            raise Rejected()
        if isinstance(n, ast.Call):
            if isinstance(n.func, ast.Name):
                if n.func.id not in BUILTINS and n.func.id != name:
                    raise Rejected()
            elif not isinstance(n.func, ast.Attribute):
                raise Rejected()
            if any(k.arg is None or k.arg.startswith("_") for k in n.keywords):
                raise Rejected()
        if isinstance(n, ast.Constant) and (not isinstance(n.value, (int, float, str, type(None)))
                                           or isinstance(n.value, int) and n.value.bit_length() > 64):
            raise Rejected()
    try:
        return compile(tree, "<algorithm>", "exec")
    except (SyntaxError, ValueError, RecursionError):
        raise Rejected() from None


def test_one(fn, args, expected):
    steps = 0

    def trace(frame, event, arg):
        nonlocal steps
        if event == "call":
            frame.f_trace_opcodes = True
        if event == "opcode":
            steps += 1
            if steps > 250000:
                raise Limit()
        return trace

    try:
        sys.settrace(trace)
        actual = fn(*args)
        return "pass" if actual == expected else "mismatch"
    except (RecursionError, Limit):
        return "limit"
    except (ArithmeticError, IndexError, ValueError, TypeError, KeyError, AttributeError, NameError, StopIteration):
        return "exception"
    finally:
        sys.settrace(None)


def grade(request):
    try:
        program = validate(request["code"], request["name"], request["signature"])
    except Rejected:
        return {"status": "rejected", "outcomes": []}
    tests = request["tests"]
    if not 1 <= len(tests) <= 256:
        raise ValueError("Test count outside bounds")
    env = {"__builtins__": {s: getattr(builtins, s) for s in BUILTINS}}
    exec(program, env)
    outcomes = []
    for row in tests:
        args, expected = ast.literal_eval(row)
        outcomes.append(test_one(env[request["name"]], args, expected))
    return {"status": "graded", "outcomes": outcomes}


if __name__ == "__main__":
    limits = runpy.run_path(str(Path(__file__).with_name("study-python-worker.py")))["install_limits"]()
    data = sys.stdin.buffer.read(262145)
    if len(data) > 262144:
        raise ValueError("Oversized request")
    print(json.dumps({"limits": limits, **grade(json.loads(data))}))
