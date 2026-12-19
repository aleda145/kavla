import {
  isPythonShape,
  resultLanguage,
  type PythonShape,
  type SQLTextAreaShape,
  type QueryNodeShape,
} from "../QueryNode/types.ts";

export type { PythonShape } from "../QueryNode/types.ts";

export type PythonExport = { name: string; type: string };

export function pythonExports(shape: QueryNodeShape): PythonExport[] | undefined {
  if (!isPythonShape(shape) || resultLanguage(shape) !== "python") return;
  const values = shape.meta.pythonExports;
  if (
    Array.isArray(values) &&
    values.every(
      (value): value is PythonExport =>
        !!value &&
        typeof value === "object" &&
        "name" in value &&
        typeof value.name === "string" &&
        /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(value.name) &&
        "type" in value &&
        typeof value.type === "string"
    )
  )
    return values;
}

export function pythonWithoutTable(shape: QueryNodeShape) {
  return isPythonShape(shape) && resultLanguage(shape) === "python" && shape.props.outputSchema === null;
}

export function pythonResultTable(shape: QueryNodeShape): string | null {
  const name = shape.meta.nativeQueryRevision;
  return typeof name === "string" && /^_kavla_result_[a-f0-9]{32}$/.test(name) ? name : null;
}

export function hasPythonInput(shape: SQLTextAreaShape, id?: PythonShape["id"]) {
  const saved = shape.meta.lastQueryResult;
  if (!saved || typeof saved !== "object" || !("pythonInputIds" in saved)) return false;
  const inputs = saved.pythonInputIds;
  return Array.isArray(inputs) && (id ? inputs.includes(id) : inputs.length > 0);
}

// Builtins and Python keywords remain usable when canvas names collide.
const keywords = new Set(
  `False None True and as assert async await break class continue def del elif else except finally for from global if
  import in is lambda nonlocal not or pass raise return try while with yield`.split(/\s+/)
);

const reserved = new Set([
  ...keywords,
  ...`result shapes pd np __name__ __builtins__
  abs aiter all any anext ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex delattr
  copyright credits exit help license quit
  dict dir divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash hex id input
  int isinstance issubclass iter len list locals map max memoryview min next object oct open ord pow print property
  range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip`.split(/\s+/),
]);

export function isPythonAttribute(name: string) {
  return /^[a-zA-Z_]\w*$/.test(name) && !keywords.has(name);
}

export function pythonReference(name: string) {
  return /^[A-Za-z_]\w*$/.test(name) && !name.startsWith("__") && !reserved.has(name)
    ? name
    : `shapes[${JSON.stringify(name)}]`;
}
