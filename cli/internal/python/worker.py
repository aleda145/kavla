"""Document kernel. Only explicit run requests execute canvas code."""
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


def run(request, namespace):
    import pandas as pd
    import pyarrow as pa

    code = request["code"]
    frames = namespace["shapes"]
    for name, path in request["inputs"].items():
        # Arrow-backed columns keep nullable 64-bit integers and decimals exact.
        frames[name] = read_input(request, name, path)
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
    table = pa.Table.from_pandas(result, preserve_index=False).replace_schema_metadata(None)
    send_result(request, table)
    return {}


def execute(request):
    namespace = {"__name__": "__main__", "shapes": {}}
    try:
        if request["mode"] == "analyze":
            return {"dependencies": dependencies(request["code"], request["names"])}
        return run(request, namespace)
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
