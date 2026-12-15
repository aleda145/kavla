import type { ChartData } from "./chart-data.ts";
import { axisCoordinateSQL, binCoordinateSQL } from "./plot-query.ts";
import type { Axis } from "./selection.ts";
import { quoteSqlString } from "../../src/duckdb/quote.ts";

// Occupied cells in the original density grid, before inversion. DuckDB's
// get_bit numbers bits from the high bit of the first byte, starting at zero.
export type ScatterMask = { columns: number; rows: number; bits: string };

export function validScatterMask(mask: ScatterMask) {
  const size = (n: number) => Number.isInteger(n) && n > 0 && n <= 256;
  return (
    mask &&
    size(mask.columns) &&
    size(mask.rows) &&
    typeof mask.bits === "string" &&
    mask.bits.length === 2 * Math.ceil((mask.columns * mask.rows) / 8) &&
    /^[0-9a-f]+$/.test(mask.bits)
  );
}

const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const encode = (bytes: Uint8Array) => Array.from(bytes, (byte) => hex[byte]).join("");

export function scatterMask(data: ChartData, selected: Uint8Array): ScatterMask | undefined {
  const { columns, rows, mode } = data.plan;
  // Preview cells may straddle the displayed grid. Only save exact masks.
  if (mode !== "density" || data.xKind === "category" || data.approximate) return;
  const bytes = new Uint8Array(Math.ceil((columns * rows) / 8));
  let xmin = Infinity,
    xmax = -Infinity,
    ymin = Infinity,
    ymax = -Infinity;
  for (let i = 0; i < data.marks.length; i++) {
    const mark = data.marks[i];
    const [left, right, bottom, top] = mark.bounds!;
    xmin = Math.min(xmin, left);
    xmax = Math.max(xmax, right);
    ymin = Math.min(ymin, bottom);
    ymax = Math.max(ymax, top);
    if (!selected[i]) continue;
    const index = Math.floor(mark.y * rows) * columns + Math.floor(mark.x * columns);
    bytes[index >> 3] |= 128 >> (index & 7);
  }
  // Constant axes are expanded for display after DuckDB bins their values at 0.5.
  if (xmin === xmax || ymin === ymax) return;
  return { columns, rows, bits: encode(bytes) };
}

export function scatterCellSQL(mask: ScatterMask, x: Axis, y: Axis, vx: string, vy: string) {
  function bin(field: string, axis: Axis, size: number) {
    const [lo, hi] = axis.domain.map((n) => `'${n}'::DOUBLE`);
    const value = axisCoordinateSQL(field, lo, hi, axis.type === "log");
    return `floor(${binCoordinateSQL(value, size)})::INTEGER`;
  }
  return `(${bin(vx, x, mask.columns)} + ${mask.columns} * ${bin(vy, y, mask.rows)})`;
}

type Layer = { mask: ScatterMask; exclude?: boolean };

function layerByte({ mask, exclude }: Layer, byteIndex: number) {
  const start = byteIndex * 2;
  const byte = parseInt(mask.bits.slice(start, start + 2), 16);
  return exclude ? byte ^ 255 : byte;
}

// Enclose whole cells, including their edges. The mask still decides membership.
function maskExtent(layer: Layer) {
  const { columns, rows } = layer.mask;
  let left = columns,
    right = 0,
    bottom = rows,
    top = 0;
  for (let start = 0; start < columns * rows; start += 8) {
    const byte = layerByte(layer, start / 8);
    if (!byte) continue;
    for (let k = 0; k < 8 && start + k < columns * rows; k++) {
      if (!(byte & (128 >> k))) continue;
      const x = (start + k) % columns;
      const y = Math.floor((start + k) / columns);
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      bottom = Math.min(bottom, y);
      top = Math.max(top, y + 1);
    }
  }
  return { left, right, bottom, top };
}

export function axisFilter(axis: Axis, field: string, start: number, end: number, size: number, timestamp?: string) {
  if (axis.type !== "linear" || (start === 0 && end === size)) return;
  const [lo, hi] = axis.domain;
  const span = hi - lo;
  if (!(span > 0) || !Number.isFinite(span)) return;
  // Allow for rounding in both DuckDB's normalization and its inverse here.
  const pad = 16 * (Number.EPSILON * Math.max(Math.abs(lo), Math.abs(hi)) + Number.MIN_VALUE);
  const min = lo + span * (start / size) - pad;
  const max = lo + span * (end / size) + pad;
  if (!Number.isFinite(min) || !Number.isFinite(max)) return;
  if (timestamp) {
    // Keep epoch_ms off the column so DuckDB can prune timestamp row groups.
    // Include fractional timestamps that epoch_ms maps to either endpoint.
    const from = Math.floor(min) - 1;
    const to = Math.ceil(max) + 1;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return;
    return `TRY_CAST(${timestamp} AS TIMESTAMP) BETWEEN epoch_ms(${from}::BIGINT) AND epoch_ms(${to}::BIGINT)`;
  }
  return `${field} BETWEEN '${min}'::DOUBLE AND '${max}'::DOUBLE`;
}

// Combine matching grids once per query, so DuckDB calculates one cell per row.
// Inversion only applies to valid observations within the original chart.
export function maskPredicate(
  layers: Layer[],
  cell: string,
  domain: string,
  filter?: { x: Axis; y: Axis; vx: string; vy: string; timestamp?: string }
) {
  const grid = layers[0].mask;
  let bits = grid.bits;
  if (layers.length > 1) {
    const union = new Uint8Array(bits.length / 2);
    for (const layer of layers) {
      for (let i = 0; i < union.length; i++) union[i] |= layerByte(layer, i);
    }
    bits = encode(union);
  }
  const target = layers.length === 1 && layers[0].exclude ? 0 : 1;
  const exact = `(CASE WHEN ${domain} THEN get_bit(from_hex(${quoteSqlString(bits)})::BIT, ${cell}) = ${target} ELSE FALSE END)`;
  if (!filter) return exact;
  const { x, y, vx, vy, timestamp } = filter;
  const { left, right, bottom, top } = maskExtent({ mask: { ...grid, bits }, exclude: target === 0 });
  if (!right) return "FALSE";
  const filters = [
    axisFilter(x, vx, left, right, grid.columns, timestamp),
    axisFilter(y, vy, bottom, top, grid.rows),
  ].filter(Boolean);
  return filters.length ? `(${filters.join(" AND ")} AND ${exact})` : exact;
}

// DuckDB indexes ASCII strings in constant time. Use @ for no match (list
// index zero returns NULL) and A through Z for the first matching drawing.
export function maskCluster(layers: Layer[], labels: string[], cell: string, domain: string) {
  const { columns, rows } = layers[0].mask;
  const codes = new Array<string>(columns * rows).fill("@");
  for (let i = layers.length - 1; i >= 0; i--) {
    const code = String.fromCharCode(65 + i);
    for (let start = 0; start < codes.length; start += 8) {
      const matches = layerByte(layers[i], start / 8);
      if (!matches) continue;
      for (let k = 0; k < 8 && start + k < codes.length; k++) {
        if (matches & (128 >> k)) codes[start + k] = code;
      }
    }
  }
  const index = `ascii(substring('${codes.join("")}', 1 + ${cell}, 1)) - 64`;
  return `CASE WHEN ${domain} THEN ([${labels.map(quoteSqlString).join(", ")}])[${index}] END`;
}
