"""Enumerate bounded syntax mutations. No task identifiers, prompts, tests or execution."""
import ast
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / ".probe-work" / "repair-cst-v1"))
import libcst as cst


def statement(node):
    if isinstance(node, cst.SimpleStatementLine) and len(node.body) == 1:
        return node.body[0]
    return None


def guarded(predicate, body):
    return cst.If(test=cst.parse_expression(predicate), body=cst.IndentedBlock(body=body))


def proposals(source):
    if not isinstance(source, str) or len(source.encode()) > 4096:
        raise ValueError("Expected a bounded function")
    module = cst.parse_module(source)
    if len(module.body) != 1 or not isinstance(module.body[0], cst.FunctionDef):
        raise ValueError("Expected one function")
    fn = module.body[0]
    if not isinstance(fn.body, cst.IndentedBlock):
        return []
    code = module.code_for_node
    params = [p.name.value for p in fn.params.params]
    names = {n.id for n in ast.walk(ast.parse(source)) if isinstance(n, ast.Name)} | set(params)
    result = []
    seen = {ast.dump(ast.parse(source))}

    def offer(action, block, new_body):
        if len(result) >= 5:
            return
        value = module.deep_replace(block, block.with_changes(body=tuple(new_body))).code
        if len(value.encode()) > 4096:
            return
        fingerprint = ast.dump(ast.parse(value))
        if fingerprint not in seen:
            result.append({"action": action, "code": value})
            seen.add(fingerprint)

    def is_callback(node):
        return isinstance(node, cst.Call) and isinstance(node.func, cst.Name) and node.func.value in params

    def visit(block):
        body = list(block.body)
        for i, (left, right) in enumerate(zip(body, body[1:])):
            a, b = statement(left), statement(right)
            if not isinstance(a, (cst.Assign, cst.Expr, cst.AugAssign)) or not isinstance(b, (cst.Assign, cst.Expr, cst.AugAssign)):
                continue
            # Do not hoist a read across its local definition.
            tree = ast.parse(code(left))
            defined = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)}
            used = {n.id for n in ast.walk(ast.parse(code(right))) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)}
            if not defined.intersection(used) and any(isinstance(n, ast.Call) for n in ast.walk(ast.parse(code(left) + code(right)))):
                offer("swap_adjacent", block, body[:i] + [right, left] + body[i + 2:])
            if not (isinstance(a, cst.Expr) and is_callback(a.value) and isinstance(b, cst.Assign) and len(b.targets) == 1):
                continue
            if left.trailing_whitespace.comment is None and not left.leading_lines:
                assigned = right.with_changes(body=[b.with_changes(value=a.value)])
                offer("capture_result", block, body[:i] + [assigned] + body[i + 2:])
                offer("guard_on_result", block, body[:i] + [guarded(code(a.value), [right])] + body[i + 2:])
            target = b.targets[0].target
            if isinstance(target, cst.Subscript) and isinstance(target.value, cst.Name) and len(target.slice) == 1:
                index = target.slice[0].slice
                if isinstance(index, cst.Index) and isinstance(index.value, cst.Name):
                    remove = cst.parse_statement(f"{code(target.value)}.pop({code(index.value)}, None)\n")
                    offer("temporary_mark", block, body[:i] + [right, left, remove] + body[i + 2:])
                    cleanup = cst.Try(body=cst.IndentedBlock(body=[left]),
                                      finalbody=cst.Finally(body=cst.IndentedBlock(body=[remove])))
                    offer("cleanup_finally", block, body[:i] + [right, cleanup] + body[i + 2:])
        for i, loop in enumerate(body):
            if not isinstance(loop, cst.For) or not isinstance(loop.target, cst.Name) or not isinstance(loop.body, cst.IndentedBlock):
                continue
            key = loop.target.value
            inner = list(loop.body.body)
            # A mapping is inferred only from a subscript or membership test on the loop key.
            syntax = ast.parse(code(loop)).body[0]
            mappings = [n.value.id for n in ast.walk(syntax) if isinstance(n, ast.Subscript) and isinstance(n.value, ast.Name)
                        and isinstance(n.slice, ast.Name) and n.slice.id == key]
            if len(inner) == 1 and isinstance(inner[0], cst.If) and not inner[0].orelse:
                branch = inner[0]
                predicate = syntax.body[0].test
                if (isinstance(predicate, ast.Compare) and len(predicate.ops) == 1 and isinstance(predicate.left, ast.Name)
                        and predicate.left.id == key and isinstance(predicate.comparators[0], ast.Name)
                        and isinstance(branch.body, cst.IndentedBlock)):
                    container = predicate.comparators[0].id
                    if isinstance(predicate.ops[0], ast.In):
                        pop = cst.parse_statement(f"{container}.pop({key}, None)\n")
                        offer("consume_on_success", branch.body, [*branch.body.body, pop])
                    elif isinstance(predicate.ops[0], ast.NotIn) and container in mappings and "prior_keys" not in names:
                        snapshot = cst.parse_statement(f"prior_keys = dict({container})\n")
                        frozen = loop.deep_replace(branch.test, cst.parse_expression(f"{key} not in prior_keys"))
                        offer("snapshot_membership", block, body[:i] + [snapshot, frozen] + body[i + 1:])
                if (isinstance(predicate, ast.UnaryOp) and isinstance(predicate.op, ast.Not)
                        and isinstance(predicate.operand, ast.Call) and isinstance(predicate.operand.func, ast.Attribute)
                        and predicate.operand.func.attr == "get"):
                    strict = branch.with_changes(test=cst.parse_expression(ast.unparse(predicate.operand) + " is False"))
                    offer("explicit_false", loop.body, [strict])
            elif mappings:
                offer("guard_unseen", loop.body, [guarded(f"{key} not in {mappings[0]}", inner)])
            if "seen_keys" not in names:
                init = cst.parse_statement("seen_keys = []\n")
                record = cst.parse_statement(f"seen_keys.append({key})\n")
                unique = guarded(f"{key} not in seen_keys", [*inner, record])
                edited = loop.with_changes(body=loop.body.with_changes(body=[unique]))
                offer("batch_distinct", block, body[:i] + [init, edited] + body[i + 1:])
            offer("guard_nonnull", loop.body, [guarded(f"{key} is not None", inner)])
            visit(loop.body)

    visit(fn.body)
    return result


if __name__ == "__main__":
    request = json.loads(sys.stdin.buffer.read(32769))
    if not isinstance(request, dict) or set(request) != {"source"}:
        raise ValueError("Only a source function is permitted")
    print(json.dumps(proposals(request["source"]), ensure_ascii=False))
