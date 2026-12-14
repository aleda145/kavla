import { lruCache } from "@uwdata/mosaic-core";
import { Query, verbatim } from "@uwdata/mosaic-sql";
import type { ChartData, ChartQuery, ColorGroup } from "./chart-data.ts";
import type { Mark } from "./ScatterMarks";
import { pointBudget } from "./planner.ts";
import { colorLimit } from "./plot-query.ts";
import type { Axis } from "./selection.ts";

export const coordinateLimit = 200_000;
type CoordinateTable = Awaited<ReturnType<ChartQuery>>;
type Coordinates = {
  x: Float64Array;
  y: Float64Array;
  // Cluster IDs index the labels on this particular subset.
  colors?: { ids: Uint8Array; labels: (string | null)[] };
};

// A live chart keeps its marks when the session evicts the underlying rows.
// Don't retain chart objects or their drawings through the coordinate cache.
export class ScatterCoordinates {
  private cache = lruCache({ maxBytes: 16 * 1024 * 1024 });
  private keys = new WeakMap<ChartData | CoordinateTable, string>();
  private next = 0;

  get(input: ChartData | CoordinateTable) {
    const key = this.keys.get(input);
    return key ? (this.cache.get(key) as Coordinates | undefined) : undefined;
  }

  set(plot: ChartData, rows: Coordinates, table?: CoordinateTable) {
    // Resizes and sibling charts can share the same revision-qualified Arrow table.
    const key = (table && this.keys.get(table)) ?? String(++this.next);
    const bytes = rows.x.byteLength + rows.y.byteLength + (rows.colors?.ids.byteLength ?? 0);
    if (table) this.keys.set(table, key);
    this.keys.set(plot, key);
    this.cache.set(key, rows, bytes);
  }

  clear() {
    this.cache.clear();
  }
}

type Grid = { columns: number; rows: number };

// Same linear normalization, floor and clamped upper endpoint as scatterCellSQL.
function cellIndex(x: Axis, y: Axis, { columns, rows }: Grid) {
  const [left, right] = x.domain;
  const [bottom, top] = y.domain;
  return (vx: number, vy: number) => {
    const col = Math.min(columns - 1, Math.floor(((vx - left) / (right - left)) * columns));
    const row = Math.min(rows - 1, Math.floor(((vy - bottom) / (top - bottom)) * rows));
    return row * columns + col;
  };
}

function density(coords: Coordinates, x: Axis, y: Axis, grid: Grid, groups: ColorGroup[], viewport = false) {
  const indexOf = cellIndex(x, y, grid);
  const bins = new Array<Mark | undefined>(grid.columns * grid.rows);
  const marks: Mark[] = [];
  let inView = 0;
  for (let i = 0; i < coords.x.length; i++) {
    const vx = coords.x[i];
    const vy = coords.y[i];
    if (viewport && (vx < x.domain[0] || vx > x.domain[1] || vy < y.domain[0] || vy > y.domain[1])) continue;
    const index = indexOf(vx, vy);
    let mark = bins[index];
    if (!mark) {
      mark = {
        x: ((index % grid.columns) + 0.5) / grid.columns,
        y: (Math.floor(index / grid.columns) + 0.5) / grid.rows,
        count: 0,
        bounds: [vx, vx, vy, vy],
      };
      bins[index] = mark;
      marks.push(mark);
    }
    const bounds = mark.bounds!;
    bounds[0] = Math.min(bounds[0], vx);
    bounds[1] = Math.max(bounds[1], vx);
    bounds[2] = Math.min(bounds[2], vy);
    bounds[3] = Math.max(bounds[3], vy);
    mark.count++;
    inView++;
    if (coords.colors) {
      const key = coords.colors.labels[coords.colors.ids[i]];
      const counts = (mark.groups ??= []);
      const group = counts.find((g) => g.key === key);
      if (group) group.count++;
      else counts.push({ key, count: 1 });
    }
  }
  if (coords.colors) {
    for (const mark of marks) mark.groups!.sort((a, b) => groups.indexOf(a.key) - groups.indexOf(b.key));
  }
  return { marks, inView };
}

function overview(
  cache: ScatterCoordinates,
  coords: Coordinates,
  fields: { x: string; y: string },
  grid: Grid,
  excluded: number,
  sql: string,
  table?: CoordinateTable
): ChartData | undefined {
  const valid = coords.x.length;
  // Sparse plots need original source labels and ordering.
  if (valid <= pointBudget) return;
  let xmin = Infinity,
    xmax = -Infinity,
    ymin = Infinity,
    ymax = -Infinity;
  for (let i = 0; i < valid; i++) {
    xmin = Math.min(xmin, coords.x[i]);
    xmax = Math.max(xmax, coords.x[i]);
    ymin = Math.min(ymin, coords.y[i]);
    ymax = Math.max(ymax, coords.y[i]);
  }
  if (xmin === xmax || ymin === ymax || !Number.isFinite(xmax - xmin) || !Number.isFinite(ymax - ymin)) return;
  const x: Axis = { field: fields.x, type: "linear", domain: [xmin, xmax] };
  const y: Axis = { field: fields.y, type: "linear", domain: [ymin, ymax] };
  const groups = [...(coords.colors?.labels ?? [])].sort((a, b) => String(a).localeCompare(String(b)));
  const plot: ChartData = {
    x,
    y,
    groups,
    valid,
    excluded,
    total: valid + excluded,
    ...density(coords, x, y, grid, groups),
    plan: { ...grid, mode: "density", sql },
    kind: "scatter",
    xKind: "number",
    reduced: true,
    stacked: false,
    categories: [],
    lineBacktracks: false,
  };
  cache.set(plot, coords, table);
  return plot;
}

// Request only two fixed-width columns. The guard row catches stale row
// counts without ever treating a truncated result as a complete chart.
export async function loadScatterCoordinates(
  query: ChartQuery,
  cache: ScatterCoordinates,
  source: string,
  rawX: string,
  rawY: string,
  fields: { x: string; y: string },
  grid: Grid
) {
  const sql = Query.from(
    verbatim(`(SELECT coalesce(TRY_CAST(${rawX} AS DOUBLE), 'NaN'::DOUBLE) AS vx,
    coalesce(TRY_CAST(${rawY} AS DOUBLE), 'NaN'::DOUBLE) AS vy
    FROM (${source}) s LIMIT ${coordinateLimit + 1}) AS scatter_coordinates`)
  ).select("*");
  const table = await query(sql);
  if (table.numRows > coordinateLimit) return;
  const cached = cache.get(table);
  if (cached) return overview(cache, cached, fields, grid, table.numRows - cached.x.length, String(sql), table);
  const x = table.getChild("vx").toArray() as Float64Array;
  const y = table.getChild("vy").toArray() as Float64Array;
  // Arrow vectors can share their storage with other charts. Never mutate them.
  let valid = 0;
  for (let i = 0; i < x.length; i++) if (Number.isFinite(x[i]) && Number.isFinite(y[i])) valid++;
  const coords = { x: new Float64Array(valid), y: new Float64Array(valid) };
  let j = 0;
  for (let i = 0; i < x.length; i++) {
    if (!Number.isFinite(x[i]) || !Number.isFinite(y[i])) continue;
    coords.x[j] = x[i];
    coords.y[j++] = y[i];
  }
  return overview(cache, coords, fields, grid, table.numRows - valid, String(sql), table);
}

export function zoomCoordinates(cache: ScatterCoordinates, full: ChartData, x: Axis, y: Axis) {
  const coords = cache.get(full);
  if (!coords || x.domain[0] === x.domain[1] || y.domain[0] === y.domain[1]) return;
  const { marks, inView } = density(coords, x, y, full.plan, full.groups, true);
  if (inView && inView <= pointBudget) return;
  return { ...full, x, y, marks, inView };
}

// Classify each occupied source bin once, then rebin its original rows
// at the destination resolution. No per-observation objects or SQL scans.
export function linkedCoordinates(
  cache: ScatterCoordinates,
  data: ChartData,
  grid: Grid,
  classify: (cell: Mark, i: number) => string | null | undefined,
  color: boolean,
  labelColor: boolean,
  excluded: number
) {
  const source = cache.get(data);
  if (!source || (color && !labelColor && !source.colors)) return;
  const { columns, rows } = data.plan;
  const selected = new Uint8Array(columns * rows);
  const labels: (string | null)[] = [];
  let count = 0;
  for (let i = 0; i < data.marks.length; i++) {
    const cell = data.marks[i];
    const label = classify(cell, i);
    if (label === undefined) continue;
    const index = Math.floor(cell.y * rows) * columns + Math.floor(cell.x * columns);
    if (labelColor && !labels.includes(label)) labels.push(label);
    if (labels.length > colorLimit) return;
    selected[index] = labelColor ? labels.indexOf(label) + 1 : 1;
    count += cell.count;
  }
  if (count <= pointBudget) return;
  const indexOf = cellIndex(data.x, data.y, data.plan);
  const x = new Float64Array(count);
  const y = new Float64Array(count);
  const ids = color ? new Uint8Array(count) : undefined;
  let j = 0;
  for (let i = 0; i < source.x.length; i++) {
    const id = selected[indexOf(source.x[i], source.y[i])];
    if (!id) continue;
    x[j] = source.x[i];
    y[j] = source.y[i];
    if (ids) {
      if (labelColor) ids[j] = id - 1;
      else {
        const label = source.colors!.labels[source.colors!.ids[i]];
        if (!labels.includes(label)) labels.push(label);
        ids[j] = labels.indexOf(label);
      }
    }
    j++;
  }
  if (j !== count) throw new Error("Scatter coordinate cache does not match the selected bins.");
  return overview(
    cache,
    { x, y, colors: ids && { ids, labels } },
    { x: data.x.field, y: data.y.field },
    grid,
    excluded,
    ""
  );
}
