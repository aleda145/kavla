import { lruCache } from "@uwdata/mosaic-core";
import { Query, verbatim } from "@uwdata/mosaic-sql";
import type { ChartData, ChartQuery, ColorGroup } from "./chart-data.ts";
import type { Mark } from "./ScatterMarks";
import { domain, pointBudget } from "./planner.ts";
import { colorLimit } from "./plot-query.ts";
import type { Axis } from "./selection.ts";
import { coordinateLine, lineMembership, timeLabel } from "./line-coordinates.ts";
import type { LinkInput } from "./viz-session.ts";

export const coordinateLimit = 1_000_000;
type CoordinateTable = Awaited<ReturnType<ChartQuery>>;
export type Coordinates = {
  x: Float64Array;
  y: Float64Array;
  pointLabels: boolean;
  time?: { date: boolean; micros?: Int16Array };
  // Cluster IDs index the labels on this particular subset.
  colors?: { ids: Uint8Array; labels: (string | null)[] };
};

// A live chart keeps its marks when the session evicts the underlying rows.
// Don't retain chart objects or their drawings through the coordinate cache.
export class ScatterCoordinates {
  private cache = lruCache({ maxBytes: 64 * 1024 * 1024 });
  private keys = new WeakMap<ChartData | CoordinateTable, string>();
  private next = 0;

  get(input: ChartData | CoordinateTable) {
    const key = this.keys.get(input);
    return key ? (this.cache.get(key) as Coordinates | undefined) : undefined;
  }

  // The footer, linked SQL and downstream plots can all ask about the same
  // drawing. Keep one row mask per cached series in the same byte budget.
  lineSelection(data: ChartData, { relation, regions }: LinkInput) {
    const rows = this.get(data);
    if (!rows || relation.kind === "clustered") return;
    const key = "line:" + this.keys.get(data);
    const signature = JSON.stringify([
      relation.kind === "selection" ? relation.drawingId : relation.label,
      relation.kind,
      regions.map((r) => [r.drawingId, r.groupName, r.series, r.x, r.y, r.polygon, r.holes, r.inverted]),
    ]);
    const previous = this.cache.get(key) as { signature: string; selected: Uint8Array; count: number } | undefined;
    if (previous?.signature === signature) return previous;
    const mask = lineMembership(data, rows, relation, regions);
    if (mask)
      this.cache.set(key, { ...mask, signature }, Math.max(1024, mask.selected.byteLength + signature.length * 2));
    return mask;
  }

  set(plot: ChartData, rows: Coordinates, table?: CoordinateTable) {
    // Resizes and sibling charts can share the same revision-qualified Arrow table.
    const key = (table && this.keys.get(table)) ?? String(++this.next);
    const bytes =
      rows.x.byteLength + rows.y.byteLength + (rows.colors?.ids.byteLength ?? 0) + (rows.time?.micros?.byteLength ?? 0);
    if (table) this.keys.set(table, key);
    this.keys.set(plot, key);
    // Account for entry overhead even for a one-point selection.
    this.cache.set(key, rows, Math.max(1024, bytes));
  }

  resize(plot: ChartData, grid: Grid, width: number, viewport?: Pick<ChartData, "x" | "y">): ChartData | undefined {
    const rows = this.get(plot);
    if (!rows) return;
    if (plot.kind === "line" && plot.xKind !== "category") {
      const line = coordinateLine(
        rows,
        { x: plot.x.field, y: plot.y.field, xKind: plot.xKind },
        grid,
        width,
        plot.plan.sql,
        viewport
      );
      if (line && !viewport) this.keys.set(line, this.keys.get(plot)!);
      return line;
    }
    if (plot.plan.columns === grid.columns && plot.plan.rows === grid.rows) return plot;
    const marks = plot.reduced ? density(rows, plot.x, plot.y, grid, plot.groups).marks : plot.marks;
    const resized = { ...plot, marks, plan: { ...plot.plan, ...grid } };
    this.keys.set(resized, this.keys.get(plot)!);
    return resized;
  }

  clear() {
    this.cache.clear();
  }
}

type Grid = { columns: number; rows: number };

export function coordinatePoint(x: number, y: number, vx: number, vy: number, group: string | null): Mark {
  return {
    x,
    y,
    xValue: String(vx),
    yValue: String(vy),
    bounds: [vx, vx, vy, vy],
    count: 1,
    group,
    colorValue: group,
  };
}

// Iterate in source order. Two points in the same display bin may be on
// opposite sides of a drawing, so each needs its own bounds and identity.
function points(coords: Coordinates, [left, right]: number[], [bottom, top]: number[], visible?: number[]) {
  const marks: Mark[] = [];
  const count = visible?.length ?? coords.x.length;
  for (let j = 0; j < count; j++) {
    const i = visible ? visible[j] : j;
    const vx = coords.x[i];
    const vy = coords.y[i];
    const group = coords.colors?.labels[coords.colors.ids[i]] ?? null;
    const x = left === right ? 0.5 : (vx - left) / (right - left);
    const y = bottom === top ? 0.5 : (vy - bottom) / (top - bottom);
    const mark = coordinatePoint(x, y, vx, vy, group);
    if (coords.time) mark.xValue = timeLabel(vx, coords.time, i);
    marks.push(mark);
  }
  return { marks, inView: marks.length, numericPoints: !coords.time };
}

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
  fields: { x: string; y: string; xKind: "number" | "time" },
  grid: Grid,
  excluded: number,
  sql: string,
  table?: CoordinateTable,
  lineWidth?: number
): ChartData | undefined {
  if (lineWidth !== undefined) {
    const line = coordinateLine(coords, fields, grid, lineWidth, sql);
    if (line) cache.set(line, coords, table);
    return line;
  }
  const valid = coords.x.length;
  const reduced = valid > pointBudget;
  if (!valid || (!reduced && !coords.pointLabels)) return;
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
  if (!Number.isFinite(xmax - xmin) || !Number.isFinite(ymax - ymin)) return;
  if (reduced && (xmin === xmax || ymin === ymax)) return;
  const x: Axis = { field: fields.x, type: "linear", domain: domain(xmin, xmax) };
  const y: Axis = { field: fields.y, type: "linear", domain: domain(ymin, ymax) };
  const groups = [...(coords.colors?.labels ?? [])].sort((a, b) => String(a).localeCompare(String(b)));
  const plot: ChartData = {
    x,
    y,
    groups,
    valid,
    excluded,
    total: valid + excluded,
    ...(reduced ? density(coords, x, y, grid, groups) : points(coords, [xmin, xmax], [ymin, ymax])),
    plan: { ...grid, mode: reduced ? "density" : "points", sql },
    kind: "scatter",
    xKind: fields.xKind,
    reduced,
    stacked: false,
    categories: [],
    lineBacktracks: false,
  };
  cache.set(plot, coords, table);
  return plot;
}

// Request only two fixed-width columns. The guard row catches stale row
// counts without ever treating a truncated result as a complete chart.
export async function loadPlotCoordinates(
  query: ChartQuery,
  cache: ScatterCoordinates,
  source: string,
  valueX: string,
  rawY: string,
  fields: { x: string; y: string; xKind: "number" | "time" },
  grid: Grid,
  pointLabels: boolean,
  line?: { width: number; rawX: string; date: boolean; bigintX: boolean; bigintY: boolean }
) {
  // Keep the transfer to two columns even for timestamp labels. The CLI
  // widens SMALLINT to 64 bits, so a third column would exceed 20 MiB at 1M.
  const timestamp = line && fields.xKind === "time" && !line.date;
  // Store DuckDB's actual epoch_ms result plus a signed submillisecond
  // remainder in the low 11 bits. This works with both rounding and truncation.
  const xSQL = timestamp
    ? `CAST(${valueX} AS DOUBLE) * 2048 + (epoch_us(TRY_CAST(${line.rawX} AS TIMESTAMP))::DOUBLE - CAST(${valueX} AS DOUBLE) * 1000)`
    : valueX;
  const sql = Query.from(
    verbatim(`(SELECT coalesce(CAST(${xSQL} AS DOUBLE), 'NaN'::DOUBLE) AS vx,
    coalesce(TRY_CAST(${rawY} AS DOUBLE), 'NaN'::DOUBLE) AS vy
    FROM (${source}) s LIMIT ${coordinateLimit + 1}) AS ${line ? "line" : "scatter"}_coordinates`)
  ).select("*");
  const table = await query(sql);
  if (table.numRows > coordinateLimit) return;
  const cached = cache.get(table);
  if (cached)
    return overview(cache, cached, fields, grid, table.numRows - cached.x.length, String(sql), table, line?.width);
  const values = table.getChild("vx").toArray() as Float64Array;
  const x = timestamp ? new Float64Array(table.numRows) : values;
  const y = table.getChild("vy").toArray() as Float64Array;
  if (line) {
    const micros = timestamp ? new Int16Array(table.numRows) : undefined;
    if (micros) {
      for (let i = 0; i < x.length; i++) {
        const value = values[i];
        if (Math.abs(value) > Number.MAX_SAFE_INTEGER) return;
        x[i] = Math.round(value / 2048);
        micros[i] = value - x[i] * 2048;
      }
    }
    const unsafe = (v: number) => Math.abs(v) > Number.MAX_SAFE_INTEGER;
    if ((line.bigintX && x.some(unsafe)) || (line.bigintY && y.some(unsafe))) return;
    const time = fields.xKind === "time" ? { date: line.date, micros } : undefined;
    return overview(cache, { x, y, pointLabels: true, time }, fields, grid, 0, String(sql), table, line.width);
  }
  // Arrow vectors can share their storage with other charts. Never mutate them.
  let valid = 0;
  for (let i = 0; i < x.length; i++) if (Number.isFinite(x[i]) && Number.isFinite(y[i])) valid++;
  // Keep the decoded arrays directly when there are no invalid pairs to remove.
  if (valid === x.length) return overview(cache, { x, y, pointLabels }, fields, grid, 0, String(sql), table);
  const coords = { x: new Float64Array(valid), y: new Float64Array(valid), pointLabels };
  let j = 0;
  for (let i = 0; i < x.length; i++) {
    if (!Number.isFinite(x[i]) || !Number.isFinite(y[i])) continue;
    coords.x[j] = x[i];
    coords.y[j++] = y[i];
  }
  return overview(cache, coords, fields, grid, table.numRows - valid, String(sql), table);
}

export function zoomCoordinates(cache: ScatterCoordinates, full: ChartData, x: Axis, y: Axis): ChartData | undefined {
  const coords = cache.get(full);
  if (!coords || x.domain[0] === x.domain[1] || y.domain[0] === y.domain[1]) return;
  // Stop collecting point indices as soon as the viewport needs bins.
  const visible: number[] = [];
  for (let i = 0; i < coords.x.length; i++) {
    if (
      coords.x[i] < x.domain[0] ||
      coords.x[i] > x.domain[1] ||
      coords.y[i] < y.domain[0] ||
      coords.y[i] > y.domain[1]
    )
      continue;
    if (visible.length === pointBudget)
      return { ...full, x, y, ...density(coords, x, y, full.plan, full.groups, true) };
    visible.push(i);
  }
  if (visible.length && !coords.pointLabels) return;
  return { ...full, x, y, ...points(coords, x.domain, y.domain, visible), plan: { ...full.plan, mode: "points" } };
}

// Classify each occupied source bin or individual point once, then project
// the selected rows at the destination resolution.
export function linkedCoordinates(
  cache: ScatterCoordinates,
  data: ChartData,
  grid: Grid,
  classify: (cell: Mark, i: number) => string | null | undefined,
  color: boolean,
  labelColor: boolean,
  excluded: number,
  lineWidth?: number
) {
  const source = cache.get(data);
  if (!source || data.xKind === "category" || (color && !labelColor && !source.colors)) return;
  if (lineWidth !== undefined && (color || excluded || !source.pointLabels)) return;
  const { columns, rows } = data.plan;
  const sparse = data.plan.mode === "points";
  const selected = new Uint8Array(sparse ? data.marks.length : columns * rows);
  const labels: (string | null)[] = [];
  let count = 0;
  for (let i = 0; i < data.marks.length; i++) {
    const cell = data.marks[i];
    const label = classify(cell, i);
    if (label === undefined) continue;
    const index = sparse ? i : Math.floor(cell.y * rows) * columns + Math.floor(cell.x * columns);
    if (labelColor && !labels.includes(label)) labels.push(label);
    if (labels.length > colorLimit) return;
    selected[index] = labelColor ? labels.indexOf(label) + 1 : 1;
    count += cell.count;
  }
  if (!count || (count <= pointBudget && !source.pointLabels)) return;
  const indexOf = cellIndex(data.x, data.y, data.plan);
  const x = new Float64Array(count);
  const y = new Float64Array(count);
  const micros = source.time?.micros && new Int16Array(count);
  const ids = color ? new Uint8Array(count) : undefined;
  let j = 0;
  for (let i = 0; i < source.x.length; i++) {
    const id = selected[sparse ? i : indexOf(source.x[i], source.y[i])];
    if (!id) continue;
    x[j] = source.x[i];
    y[j] = source.y[i];
    if (micros) micros[j] = source.time!.micros![i];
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
  const time = source.time && { date: source.time.date, micros };
  if (j !== count) throw new Error("Scatter coordinate cache does not match the selected bins.");
  return overview(
    cache,
    { x, y, pointLabels: source.pointLabels, time, colors: ids && { ids, labels } },
    { x: data.x.field, y: data.y.field, xKind: data.xKind },
    grid,
    excluded,
    "",
    undefined,
    lineWidth
  );
}

export function linkedLineCoordinates(
  cache: ScatterCoordinates,
  data: ChartData,
  input: LinkInput,
  grid: Grid,
  lineWidth?: number
) {
  const source = cache.get(data);
  if (!source || data.xKind === "category") return;
  // Adding a cluster label leaves coordinates and gaps intact on an uncolored line.
  if (input.relation.kind === "clustered") {
    return lineWidth === undefined ? undefined : cache.resize(data, grid, lineWidth);
  }
  const membership = cache.lineSelection(data, input);
  if (!membership?.count) return;
  const { count, selected } = membership;
  const x = new Float64Array(count);
  const y = new Float64Array(count);
  const micros = source.time?.micros && new Int16Array(count);
  let j = 0;
  for (let i = 0; i < source.x.length; i++) {
    if (!(selected[i >> 3] & (1 << (i & 7)))) continue;
    x[j] = source.x[i];
    y[j] = source.y[i];
    if (micros) micros[j] = source.time!.micros![i];
    j++;
  }
  const time = source.time && { date: source.time.date, micros };
  return overview(
    cache,
    { x, y, pointLabels: source.pointLabels, time },
    { x: data.x.field, y: data.y.field, xKind: data.xKind },
    grid,
    0,
    "",
    undefined,
    lineWidth
  );
}
