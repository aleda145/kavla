"""One analysis or run per process. Only the run path executes canvas code."""
import ast
import builtins
import dis
import json
import keyword
import linecache
import os
import sys
import traceback
from types import CodeType


def is_variable(name):
    return (
        name.isidentifier()
        and not keyword.iskeyword(name)
        and not name.startswith("__")
        and name not in {"result", "shapes"}
        and not hasattr(builtins, name)
    )


def dependencies(code, names):
    tree = ast.parse(code, filename="<canvas>")
    available = set(names)
    found = {}

    # Ask the compiler which reads really look up a global. A name inside a
    # comprehension, a function parameter, or an import may shadow a canvas
    # input. A read before assignment (orders = orders.copy()) still needs it.
    def reads(block):
        bound = set()
        referenced = {}
        for op in dis.get_instructions(block):
            name = op.argval
            if op.opname in ("STORE_NAME", "STORE_GLOBAL"):
                bound.add(name)
            elif op.opname in ("LOAD_NAME", "LOAD_GLOBAL") and name not in bound:
                referenced[name] = None
        for constant in block.co_consts:
            if isinstance(constant, CodeType):
                for name in reads(constant):
                    if name not in bound:
                        referenced[name] = None
        return referenced

    for name in reads(compile(tree, "<canvas>", "exec")):
        if name in available and is_variable(name):
            found[name] = None
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name) and node.value.id == "shapes"):
            continue
        key = node.slice
        if not isinstance(key, ast.Constant) or not isinstance(key.value, str):
            raise ValueError(f'Use a literal shape name like shapes["orders"] on line {node.lineno}.')
        if key.value not in available:
            raise ValueError(f'Unknown shape "{key.value}" on line {node.lineno}.')
        found[key.value] = None
    return list(found)


def run(code, inputs, output):
    import pandas as pd
    import pyarrow as pa
    import pyarrow.parquet as pq

    frames = {}
    namespace = {"__name__": "__main__", "shapes": frames}
    for name, path in inputs.items():
        # Arrow-backed columns keep nullable 64-bit integers and decimals exact.
        frames[name] = pd.read_parquet(path, engine="pyarrow", dtype_backend="pyarrow")
        if is_variable(name):
            namespace[name] = frames[name]

    linecache.cache["<canvas>"] = (len(code), None, code.splitlines(True), "<canvas>")
    exec(compile(code, "<canvas>", "exec"), namespace)
    result = namespace.get("result")
    if not isinstance(result, pd.DataFrame):
        raise TypeError("Assign a pandas DataFrame to result, e.g. result = orders.copy()")
    # Keep group keys from groupby(...).agg(...) as ordinary SQL columns.
    # An unnamed row index has no meaning outside this DataFrame.
    keys = [i for i, name in enumerate(result.index.names) if name is not None and name not in result.columns]
    if keys:
        result = result.reset_index(level=keys)
    if not len(result.columns):
        raise ValueError("result needs at least one column.")
    names = [str(column) for column in result.columns]
    if any(not name.strip() for name in names) or len({name.casefold() for name in names}) != len(names):
        raise ValueError("result needs non-empty, unique column names (ignoring case).")
    result.columns = names
    table = pa.Table.from_pandas(result, preserve_index=False)
    pq.write_table(table, output, compression="snappy")
    return {}


def main():
    request = json.load(sys.stdin)
    response_path = os.path.abspath("response.json")
    try:
        if request["mode"] == "analyze":
            response = {"dependencies": dependencies(request["code"], request["names"])}
        else:
            response = run(request["code"], request["inputs"], os.path.abspath("result.parquet"))
    except BaseException as exc:
        frames = traceback.extract_tb(exc.__traceback__)
        line = getattr(exc, "lineno", None)
        for frame in frames:
            if frame.filename == "<canvas>":
                line = frame.lineno
        message = "".join(traceback.format_exception_only(type(exc), exc)).strip()
        response = {"error": message[-8192:], "line": line}
        if line and not isinstance(exc, SyntaxError):
            response["error"] = f"Line {line}: {response['error']}"
        if request["mode"] == "run" and len(frames) > 2:
            response["traceback"] = "".join(traceback.format_list(frames[2:]))[-16384:]
    with open(response_path, "w", encoding="utf-8") as file:
        json.dump(response, file)


if __name__ == "__main__":
    main()
