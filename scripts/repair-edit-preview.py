"""Preview a verified historical edit on model-visible Python. Requires parso==0.8.7."""
import ast
import json
import sys

import parso


def effect(statement, parameters):
    """Identify a parameter-backed mapping write or callback, allowing an assigned result."""
    try:
        parsed = ast.parse(statement.get_code(include_prefix=False)).body
    except (ValueError, SyntaxError):
        return None
    if len(parsed) != 1:
        return None
    node = parsed[0]
    if isinstance(node, ast.Assign) and len(node.targets) == 1:
        target = node.targets[0]
        if isinstance(target, ast.Subscript) and isinstance(target.value, ast.Name) and target.value.id in parameters:
            if any(isinstance(n, (ast.Call, ast.NamedExpr, ast.Await, ast.Yield)) for n in ast.walk(node)):
                return None
            return ("write", parameters.index(target.value.id), {n.id for n in ast.walk(node) if isinstance(n, ast.Name)}, None)
        if not isinstance(target, ast.Name):
            return None
    elif not isinstance(node, ast.Expr):
        return None
    call = node.value
    if isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id in parameters:
        binds = node.targets[0].id if isinstance(node, ast.Assign) else None
        return ("call", parameters.index(call.func.id), {n.id for n in ast.walk(call) if isinstance(n, ast.Name)}, binds)
    return None


def sites(code):
    if len(code.encode()) > 16384 or "\r" in code:
        return []
    tree = parso.parse(code, error_recovery=False)
    functions = list(tree.iter_funcdefs())
    if len(functions) != 1 or any(n.type not in ("funcdef", "endmarker") for n in tree.children):
        return []
    fun = functions[0]
    parameters = [p.name.value for p in fun.get_params()]
    lines = code.split("\n")
    pairs = []
    pending = [fun.get_suite()]
    while pending:
        node = pending.pop()
        children = getattr(node, "children", ())
        pending.extend(c for c in children if c.type not in ("classdef", "funcdef", "async_funcdef", "decorated"))
        if node.type != "suite":
            continue
        for left, right in zip(children, children[1:]):
            if left.type != "simple_stmt" or right.type != "simple_stmt":
                continue
            i, j = left.start_pos[0] - 1, right.start_pos[0] - 1
            if j != i + 1 or left.start_pos[1] != right.start_pos[1]:
                continue
            if any("#" in line or ";" in line or line.rstrip().endswith("\\") for line in lines[i:j + 1]):
                continue
            if left.get_last_leaf().start_pos[0] != i + 1 or right.get_last_leaf().start_pos[0] != j + 1:
                continue
            first, second = effect(left, parameters), effect(right, parameters)
            if first and second and first[0] == "write" and second[0] == "call" and first[1] != second[1]:
                if parameters[first[1]] not in second[2] and second[3] not in first[2]:
                    pairs.append((i, (first[:2], second[:2])))
    return pairs


def swap(code, i):
    lines = code.split("\n")
    lines[i], lines[i + 1] = lines[i + 1], lines[i]
    return "\n".join(lines)


def preview(before, after, target):
    """Return one candidate only when the complete historical change and unique target match."""
    if not all(isinstance(code, str) and 0 < len(code.encode()) <= 16384 for code in (before, after, target)):
        return None
    try:
        historical = [shape for i, shape in sites(before) if swap(before, i) == after]
        if len(historical) != 1:
            return None
        hits = [i for i, shape in sites(target) if shape == historical[0]]
        if len(hits) != 1:
            return None
        candidate = swap(target, hits[0])
        parso.parse(candidate, error_recovery=False)
        return candidate
    except (parso.ParserSyntaxError, SyntaxError, ValueError, RecursionError):
        return None


if __name__ == "__main__":
    request = json.load(sys.stdin)
    print(json.dumps({"candidate": preview(request["before"], request["after"], request["target"])}))
