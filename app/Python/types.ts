import type { TLBaseShape, TLShape } from "tldraw";
import type { SQLTextAreaShape } from "../SQLTextArea/sql-text-area-types";

export type PythonShape = TLBaseShape<
  "python-text-area",
  SQLTextAreaShape["props"] & {
    // Older Python canvases stored these in the shape. New runs keep console output in memory.
    output?: string;
    errorLine?: number | null;
  }
>;

export type ComputeShape = SQLTextAreaShape | PythonShape;

export function isComputeShape(shape: TLShape | undefined): shape is ComputeShape {
  return shape?.type === "sql-text-area" || shape?.type === "python-text-area";
}

export function pythonResultTable(shape: PythonShape): string | null {
  const name = shape.meta.nativeQueryRevision;
  return typeof name === "string" && /^_kavla_result_[a-f0-9]{32}$/.test(name) ? name : null;
}

export function hasPythonInput(shape: SQLTextAreaShape, id?: TLShape["id"]) {
  const saved = shape.meta.lastQueryResult;
  if (!saved || typeof saved !== "object" || !("pythonInputIds" in saved)) return false;
  const inputs = saved.pythonInputIds;
  return Array.isArray(inputs) && (id ? inputs.includes(id) : inputs.length > 0);
}

// Builtins and Python keywords remain usable when canvas names collide.
const reserved = new Set(
  `False None True and as assert async await break class continue def del elif else except finally for from global if
  import in is lambda nonlocal not or pass raise return try while with yield result shapes pd np __name__ __builtins__
  abs aiter all any anext ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex delattr
  copyright credits exit help license quit
  dict dir divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash hex id input
  int isinstance issubclass iter len list locals map max memoryview min next object oct open ord pow print property
  range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip`.split(/\s+/)
);

export function pythonReference(name: string) {
  return /^[a-z_]\w*$/.test(name) && !name.startsWith("__") && !reserved.has(name)
    ? name
    : `shapes[${JSON.stringify(name)}]`;
}
