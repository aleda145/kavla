"""Document kernel. Only run requests execute canvas code."""
import ast
import builtins
import dis
import http.client
import io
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


# Only the latest successful publication per node lives in this kernel.
published = {}


def parse_node(code):
    tree = ast.parse(code, filename="<canvas>")
    names = []
    for statement in tree.body:
        if not isinstance(statement, ast.Return):
            continue
        value = statement.value
        items = value.elts if isinstance(value, ast.Tuple) else [value]
        if statement is not tree.body[-1] or not items or not all(isinstance(item, ast.Name) for item in items):
            raise SyntaxError("End the node with return followed by variable names, e.g. return df, threshold.",
                              ("<canvas>", statement.lineno, statement.col_offset + 1, code.splitlines()[statement.lineno - 1]))
        names = [item.id for item in items]
        if len(set(names)) != len(names):
            raise ValueError("Return each variable only once.")
        # Preserve reads and line numbers for dependency analysis and tracebacks.
        tree.body[-1] = ast.copy_location(ast.Expr(value=value), statement)
    return tree, names


def dependencies(code, names):
    tree, _ = parse_node(code)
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


def read_input(request, name, path):
    import pandas as pd
    import pyarrow as pa

    connection = http.client.HTTPConnection("127.0.0.1", request["port"])
    try:
        connection.request("GET", path, headers={"Authorization": "Bearer " + request["auth"]})
        with connection.getresponse() as response:
            if response.status != 200:
                raise RuntimeError(response.read().decode("utf-8").strip())
            with pa.ipc.open_stream(response) as stream:
                table = stream.read_all()
            # Consume the HTTP terminator too. A dropped connection at a
            # batch boundary must not be interpreted as a complete input.
            if response.read():
                raise RuntimeError("Unexpected data after Arrow stream")
            return table.to_pandas(types_mapper=pd.ArrowDtype)
    except Exception as exc:
        raise RuntimeError(f'Could not load Python input "{name}": {exc}') from exc
    finally:
        connection.close()


class ArrowUpload(io.RawIOBase):
    """File-like sink for PyArrow. Stream HTTP chunks without buffering the full result."""

    def __init__(self, connection):
        super().__init__()
        self.connection = connection

    def writable(self):
        return True

    def write(self, data):
        if len(data):
            self.connection.send(f"{len(data):x}\r\n".encode("ascii"))
            self.connection.send(data)
            self.connection.send(b"\r\n")
        return len(data)


def send_result(request, table):
    import pyarrow as pa

    connection = http.client.HTTPConnection("127.0.0.1", request["port"])
    try:
        connection.putrequest("PUT", "/result")
        connection.putheader("Authorization", "Bearer " + request["auth"])
        connection.putheader("Transfer-Encoding", "chunked")
        connection.endheaders()
        # Combine the small IPC metadata writes. Each batch fits one DuckDB vector.
        with io.BufferedWriter(ArrowUpload(connection), 256 * 1024) as output:
            with pa.ipc.new_stream(output, table.schema) as stream:
                stream.write_table(table, max_chunksize=2048)
        connection.send(b"0\r\n\r\n")
        with connection.getresponse() as response:
            if response.status != 204:
                raise RuntimeError(response.read().decode("utf-8").strip())
    finally:
        connection.close()


# Snapshots contain display data only. Do not retain local objects or inspect
# iterators, user-defined properties, or repr() methods to populate a hover.
def short_text(text, limit=96):
    return text if len(text) <= limit else text[:limit - 1] + "…"


def display_scalar(value):
    import datetime
    import decimal
    import numpy as np
    import pandas as pd

    if value is None or value is pd.NA or value is pd.NaT:
        return "None"
    if type(value) is str:
        return repr(short_text(value, 160))
    if type(value) is int and value.bit_length() > 4096:
        return None
    if type(value) in (bool, float, int, complex, decimal.Decimal, datetime.date,
                       datetime.datetime, datetime.timedelta, pd.Timestamp, pd.Timedelta):
        return short_text(str(value), 160)
    if type(value).__module__ == "numpy" and isinstance(value, np.generic) and value.dtype.kind in "biufcMmUS":
        return short_text(str(value), 160)
    return None


def distribution(values, size, dtype=None):
    import datetime
    import decimal
    import math
    import pandas as pd
    from collections import Counter

    stats = {"size": size, "sample": len(values), "missing": 0}
    if dtype:
        stats["dtype"] = dtype
    clean = []
    for value in values:
        if (value is None or value is pd.NA or value is pd.NaT
                or (type(value) is float and math.isnan(value))
                or (type(value) is decimal.Decimal and value.is_nan())):
            stats["missing"] += 1
        elif type(value) in (int, float, str, bool, datetime.date, datetime.datetime, pd.Timestamp, decimal.Decimal):
            clean.append(value)
        else:
            return {"size": size, "dtype": dtype or "object"}
    if not clean:
        return stats
    kinds = {type(v) for v in clean}
    if not dtype:
        stats["dtype"] = type(clean[0]).__name__ if len(kinds) == 1 else "mixed"
    numeric = kinds <= {int, float, decimal.Decimal}
    temporal = kinds <= {datetime.date, datetime.datetime, pd.Timestamp}
    if numeric:
        finite = [v for v in clean if math.isfinite(v)]
        stats["infinite"] = len(clean) - len(finite)
        clean = finite
        if not clean:
            return stats
    stats["distinct"] = len(set(clean))
    if numeric or temporal:
        clean.sort()
        stats["min"] = str(clean[0])
        stats["max"] = str(clean[-1])
        if numeric:
            import statistics
            if kinds <= {int, decimal.Decimal}:
                with decimal.localcontext() as context:
                    context.prec = 48
                    mid = len(clean) // 2
                    left, right = clean[(len(clean) - 1) // 2], clean[mid]
                    stats["median"] = str((decimal.Decimal(left) + decimal.Decimal(right)) / 2)
                    mean = decimal.Decimal(sum(clean)) / len(clean)
                    stats["mean"] = str(mean) if mean.as_tuple().exponent >= -6 else format(mean, ".6f")
            else:
                stats["median"] = str(statistics.median(clean))
                stats["mean"] = format(statistics.fmean(clean), ".6g")
        if stats["distinct"] > 8:
            # Subtract the origin before converting to float so adjacent BIGINT
            # IDs above 2**53 remain distinguishable.
            start, end = clean[0], clean[-1]
            span = end - start
            bins = min(20, max(5, round(len(clean) ** .5)))
            counts = [0] * bins
            for value in clean:
                counts[min(bins - 1, int((value - start) / span * bins))] += 1
            if kinds == {datetime.date}:
                edges = [str(start + datetime.timedelta(days=math.ceil(span.days * i / bins))) for i in range(bins + 1)]
            elif temporal:
                edges = [str(start + span * i / bins) for i in range(bins + 1)]
            elif kinds <= {int, decimal.Decimal}:
                edges = [str(start + decimal.Decimal(span) * i / bins) for i in range(bins + 1)]
            else:
                edges = [str(start + span * i / bins) for i in range(bins + 1)]
                edges[-1] = str(end)
            stats.update(counts=counts, edges=edges)
            return stats
    top = Counter(clean).most_common(8 if numeric or temporal else 6)
    if numeric or temporal:
        top.sort()
    stats["top"] = [{"value": short_text(str(v)) if v != "" else "''", "count": n} for v, n in top]
    return stats


def variable_previews(namespace, frames, returned, exports, variables):
    import numpy as np
    import pandas as pd
    import random
    import types
    from collections import deque
    from itertools import islice

    # Bound both run overhead and response size independently of table size.
    remaining = 32768
    budget = 192 * 1024
    profiles = []
    samples = {}
    pending = deque()

    def summarize(value):
        nonlocal remaining
        kind = type(value)
        array = kind is np.ndarray
        size = int(value.size) if array else len(value)
        dtype = short_text(str(value.dtype)) if array or kind is pd.Series else None
        count = min(per_vector, size, remaining)
        if not count and size:
            return {"size": size, "dtype": dtype or "object"}
        remaining -= count
        if (size, count) not in samples:
            samples[size, count] = sorted(random.Random(0).sample(range(size), count)) if count < size else range(size)
        indices = samples[size, count]
        if kind is pd.Series:
            selected = value.iloc[indices] if count < size else value
            values = selected.tolist()
        elif array:
            selected = value.flat[list(indices)]
            if value.dtype.kind == "M":
                selected = selected.astype("datetime64[us]")
            values = selected.tolist()
        else:
            values = [value[i] for i in indices]
        # Arrow-backed Series can yield numpy scalars even after tolist().
        values = [v.item() if type(v).__module__ == "numpy" and isinstance(v, np.generic)
                  and v.dtype.kind in "biufU" else v for v in values]
        return distribution(values, size, dtype)

    def describe(value, children):
        kind = type(value)
        if kind is pd.DataFrame:
            columns = []
            for i, label in enumerate(islice(value.columns, 32)):
                name = label if type(label) is str else display_scalar(label)
                if name is None:
                    continue
                column = value.iloc[:, i]
                try:
                    stats = summarize(column)
                except (ArithmeticError, TypeError, ValueError, IndexError, NotImplementedError):
                    stats = {"size": len(column), "dtype": short_text(str(column.dtype))}
                columns.append({"name": short_text(name, 180), **stats})
            return {"shape": list(value.shape), "columns": columns}
        if kind in (pd.Series, np.ndarray, list, tuple, range):
            shape = list(value.shape) if kind is np.ndarray else None
            return {"shape": shape, "stats": summarize(value)}
        if kind is dict:
            entries = []
            for key, item in islice(value.items(), 32):
                label = display_scalar(key)
                if label is not None:
                    item_type = short_text(type.__getattribute__(type(item), "__name__"))
                    entry = {"key": label, "type": item_type, "value": display_scalar(item) or item_type}
                    entries.append(entry)
                    if type(item) in (dict, pd.DataFrame, pd.Series, np.ndarray, list, tuple, range, types.FunctionType):
                        children.append((entry, item))
            return {"size": len(value), "entries": entries}
        if kind is types.FunctionType:
            code = value.__code__
            pos = code.co_argcount
            end = pos + code.co_kwonlyargcount
            args = list(code.co_varnames[:pos])
            if code.co_posonlyargcount:
                args.insert(code.co_posonlyargcount, "/")
            if code.co_flags & 4:  # CO_VARARGS
                args.append("*" + code.co_varnames[end])
            elif code.co_kwonlyargcount:
                args.append("*")
            args.extend(code.co_varnames[pos:end])
            if code.co_flags & 8:  # CO_VARKEYWORDS
                args.append("**" + code.co_varnames[end + bool(code.co_flags & 4)])
            return {"value": short_text(value.__name__ + "(" + ", ".join(args) + ")", 180)}
        return {"value": display_scalar(value)}

    # Prioritize published values, followed by locals and the input tables.
    # An upstream Python object already has a snapshot at its definition.
    locals_first = [name for name in namespace if type(name) is str and name not in frames]
    names = dict.fromkeys([*returned, *locals_first, *frames])
    # Share the sample budget across columns and standalone variables so one
    # wide frame cannot consume every slot before a small Series is visited.
    vectors = 0
    for name in islice(names, 128):
        value = namespace.get(name, frames.get(name))
        if type(value) is pd.DataFrame:
            vectors += min(32, len(value.columns))
        elif type(value) in (pd.Series, np.ndarray, list, tuple, range):
            vectors += 1
    per_vector = min(1024, max(64, remaining // max(vectors, 1)))
    for name in names:
        if type(name) is not str or name.startswith("__") or name == "shapes" or len(name) > 256:
            continue
        value = namespace.get(name, frames.get(name))
        if type(value) is types.ModuleType or (name in variables and name not in returned and value is variables[name]):
            continue
        if len(profiles) >= 96 or budget < 512:
            break
        if name in exports:
            role = "export"
        elif name in returned:
            role = "table"
        elif name in frames and frames[name] is value:
            role = "input"
        else:
            role = "local"
        base = {"name": name, "type": short_text(type.__getattribute__(type(value), "__name__")), "role": role}
        children = []
        try:
            profile = {**base, **describe(value, children)}
            length = len(json.dumps(profile, allow_nan=False))
        except Exception:
            # Extension dtypes can fail during sampling. Preserve the type and
            # the successful query even if there is no usable distribution.
            profile = base
            length = len(json.dumps(base))
        if length > budget:
            profile = base
            length = len(json.dumps(base))
        budget -= length
        profiles.append(profile)
        if "entries" in profile:
            pending.extend((entry, item, (id(value),)) for entry, item in children)

    # Expand dictionaries breadth first with the sample and byte budgets left
    # after top-level variables. A recursive dictionary must stay a leaf.
    for _ in range(96):
        if not pending or budget < 512:
            break
        entry, item, parents = pending.popleft()
        if id(item) in parents:
            continue
        children = []
        try:
            detail = describe(item, children)
            length = len(json.dumps(detail, allow_nan=False)) + len(', "detail": ')
        except Exception:
            # An unsupported nested dtype should not hide its siblings.
            continue
        if length > budget:
            continue
        entry["detail"] = detail
        budget -= length
        if len(parents) < 5:
            path = parents + (id(item),)
            pending.extend((child, value, path) for child, value in children)
    return profiles


def run(request, namespace):
    import pandas as pd

    code = request["code"]
    tree, names = parse_node(code)
    injected = {}
    for name, source in (request.get("variables") or {}).items():
        version, values = published.get(source["id"], (None, {}))
        if version != source["version"] or name not in values:
            raise ValueError(f'Run Python node "{source["owner"]}" again to restore "{name}" in this kernel.')
        namespace[name] = injected[name] = values[name]
    frames = namespace["shapes"]
    for name, knob in (request.get("knobs") or {}).items():
        import datetime
        value = knob["value"]
        if knob["type"] == "date":
            value = datetime.date.fromisoformat(value)
        elif knob["type"] == "datetime":
            value = datetime.datetime.fromisoformat(value)
        frames[name] = value
        if is_variable(name):
            namespace[name] = value
    for name, path in request["inputs"].items():
        # Arrow-backed columns keep nullable 64-bit integers and decimals exact.
        frames[name] = read_input(request, name, path)
        if is_variable(name):
            namespace[name] = frames[name]

    linecache.cache["<canvas>"] = (len(code), None, code.splitlines(True), "<canvas>")
    exec(compile(tree, "<canvas>", "exec"), namespace)
    result = None
    exports = {}
    occupied = set(request.get("occupied") or [])
    if not names and "result" in namespace:
        result = namespace["result"]
        if not isinstance(result, pd.DataFrame):
            raise TypeError("For non-DataFrame values, use a named variable and return it, e.g. return threshold.")
    for name in names:
        value = namespace[name]
        if isinstance(value, pd.DataFrame):
            if result is not None:
                raise ValueError("Return at most one DataFrame per node.")
            result = value
        else:
            if not is_variable(name):
                raise ValueError(f'"{name}" is reserved. Rename it before returning it.')
            if name in occupied:
                raise ValueError(f'"{name}" already belongs to another node on this page. Choose another name.')
            exports[name] = value

    if result is not None:
        if request["name"] in exports or request["name"] in occupied:
            raise ValueError(f'The table name "{request["name"]}" is already in use. Choose another name.')
        publish_table(request, result)

    returned = names or (["result"] if result is not None else [])
    previews = variable_previews(namespace, frames, returned, exports, injected)
    if exports:
        published[request["shapeId"]] = (request["version"], exports)
    else:
        published.pop(request["shapeId"], None)
    return {
        "exports": [{"name": name, "type": type(value).__name__} for name, value in exports.items()],
        "hasTable": result is not None,
        "previews": previews,
        "version": request["version"],
    }


def publish_table(request, result):
    import pyarrow as pa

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
    table = pa.Table.from_pandas(result, preserve_index=False).replace_schema_metadata(None)
    send_result(request, table)


def execute(request):
    namespace = {"__name__": "__main__", "shapes": {}}
    keep_globals = False
    try:
        if request["mode"] == "analyze":
            names = dependencies(request["code"], request["names"])
            # A kernel may have expired while DuckDB still has its tables.
            # Report versions only, never serialize the shared Python objects.
            live = [version for version, values in published.values() if values.keys() & set(names)]
            return {"dependencies": names, "liveVersions": live}
        response = run(request, namespace)
        # A returned function or class may still need private globals.
        keep_globals = bool(response["exports"])
        return response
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
        return response
    finally:
        # Functions defined in a node can otherwise keep its DataFrames alive
        # through their reference to the globals dictionary.
        if not keep_globals:
            namespace.clear()
        linecache.cache.pop("<canvas>", None)


def main():
    # Keep input() and child processes away from the kernel command stream.
    commands = os.fdopen(os.dup(0), "rb")
    control = os.dup(1)
    with open(os.devnull, "rb") as empty:
        os.dup2(empty.fileno(), 0)
    root = os.getcwd()
    environment = os.environ.copy()
    path = sys.path.copy()
    for line in commands:
        request = json.loads(line)
        marker = b"\n" + request["token"].encode("ascii") + b"\n"
        os.write(control, marker)
        directory = request["directory"]
        os.chdir(directory)
        response = execute(request)
        os.chdir(root)
        sys.stdin, sys.stdout, sys.stderr = sys.__stdin__, sys.__stdout__, sys.__stderr__
        os.dup2(control, 1)
        os.dup2(control, 2)
        sys.argv = ["-c"]
        sys.path = path.copy()
        if os.environ != environment:
            os.environ.clear()
            os.environ.update(environment)
        with open(os.path.join(directory, "response.json"), "w", encoding="utf-8") as file:
            json.dump(response, file)
        os.write(control, marker)


if __name__ == "__main__":
    main()
