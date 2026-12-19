import { getColumnTypeMutedColor } from "../util/column-colors";

// Python sees both SQL schema types and pandas/Arrow dtypes for the same column.
// Only simplify display labels. The kernel and language server need the real types.
export function pythonTypeLabel(type: string): string {
  const name = type.trim().replace(/\[pyarrow\]$/i, "");
  if (/^[<>|]U\d+$/.test(name)) return "str";
  if (/^[<>|]S\d+$/.test(name) || /^fixed_size_binary\[/.test(name)) return "bytes";
  if (/\[\d*\]$/.test(name)) return "list";

  // Drop widths, decimal precision, time units and nested field definitions.
  const base = name
    .split(/[\[(<]/, 1)[0]
    .trim()
    .toLowerCase()
    .replace(/\d+$/, "");
  if (/^u?(tinyint|smallint|int|integer|bigint|hugeint|long|short)$/.test(base)) return "int";
  if (["float", "double", "double precision", "real", "half", "halffloat", "longdouble"].includes(base)) return "float";
  if (["decimal", "numeric", "bignumeric"].includes(base)) return "decimal";
  if (base === "complex") return "complex";
  if (["str", "str_", "string", "large_string", "varchar", "char", "text", "utf"].includes(base)) return "str";
  if (["bytes", "bytes_", "binary", "large_binary", "blob"].includes(base)) return "bytes";
  if (["bool", "bool_", "boolean"].includes(base)) return "bool";
  if (base === "datetime" || base.startsWith("timestamp")) return "datetime";
  if (base === "date") return "date";
  if (["time", "timetz", "time with time zone", "time without time zone"].includes(base)) return "time";
  if (["timedelta", "duration", "interval"].includes(base)) return "duration";
  if (["category", "categorical", "dictionary"].includes(base)) return "category";
  if (["list", "large_list", "fixed_size_list"].includes(base)) return "list";
  if (base === "map" || base === "struct") return "dict";
  if (base === "ndarray" || base === "array") return "array";
  if (base === "nonetype" || base === "null") return "None";
  return name;
}

export function pythonTypeColor(label: string) {
  if (label === "str" || label === "category") return getColumnTypeMutedColor("STRING");
  if (label === "duration") return getColumnTypeMutedColor("TIME");
  if (["dict", "tuple", "array", "Series", "range", "set"].includes(label)) return getColumnTypeMutedColor("LIST");
  return getColumnTypeMutedColor(label);
}
