import { quoteSqlString } from "../../src/duckdb/quote.ts";
import { barAggregations, type BarAggregation } from "../chart-shape-types.ts";
import {
  axisFilter,
  maskCluster,
  maskPredicate,
  scatterCellSQL,
  validScatterMask,
  type ScatterMask,
} from "./scatter-mask.ts";

// Analytical coordinates, shared by SQL and every renderer. Never use rendered
// row IDs as the authoritative selection, including when the plot shows bins.
export type Point = { x: number; y: number };
export type StrokeBand = {
  path: Point[];
  width: number;
  // Original drawing pixels mapped into analytical space. All three anchors move with the selection.
  frame: [Point, Point, Point];
};
export type Axis = { field: string; type: "linear" | "log"; domain: [number, number] };
export type OutlineStyle = {
  color: string;
  width: number;
  opacity: number;
  dash: "draw" | "solid" | "dashed" | "dotted";
};
export type BarKey = [category: string | null, group: string | null];
export type ScatterBounds = [xmin: number, xmax: number, ymin: number, ymax: number];
export type SeriesSelection =
  | (({ kind: "line" } | { kind: "scatter"; boxes?: ScatterBounds[]; excludeBoxes?: boolean; mask?: ScatterMask }) &
      ({ xKind: "number" | "time" } | { xKind: "category"; categories: (string | null)[] }))
  | { kind: "bar"; color: string | null; stacked: boolean; keys: BarKey[]; aggregation?: BarAggregation };

export type ChartSelection = ({ version: 1; series?: undefined } | { version: 2; series: SeriesSelection }) & {
  semantics: "observations";
  policy: "live";
  sourceId: string;
  sourceRevision: string;
  sourceSQL: string;
  chartId: string;
  drawingId: string;
  x: Axis;
  y: Axis;
  polygon: Point[];
  holes?: Point[][];
  strokeBand?: StrokeBand;
  inverted?: boolean;
  groupName?: string;
  // Present when the chart owns the stroke. drawingId is provenance only;
  // older saved selections may still refer to a standalone canvas drawing.
  outline?: OutlineStyle;
};

// Inclusive boundaries in normalized scale space. This is a numerical tolerance,
// not a pixel hit radius. SQL and immediate feedback use the same policy.
export const boundaryEpsilon = 1e-12;
export const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (value: number) => {
  if (!Number.isFinite(value)) throw new Error("Selection coordinates must be finite.");
  return value.toString();
};

export function normalize(value: number, axis: Axis): number {
  const transform = axis.type === "log" ? Math.log : (n: number) => n;
  return (transform(value) - transform(axis.domain[0])) / (transform(axis.domain[1]) - transform(axis.domain[0]));
}

export function coordinateSQL(axis: Axis, qualifier = "observation"): string {
  return normalizedSQL(axis, `CAST(${identifier(qualifier)}.${identifier(axis.field)} AS DOUBLE)`);
}

function normalizedSQL(axis: Axis, value: string): string {
  const transform = (n: number) => (axis.type === "log" ? Math.log(n) : n);
  const lo = transform(axis.domain[0]);
  const span = transform(axis.domain[1]) - lo;
  if (!Number.isFinite(span) || span === 0) throw new Error("The axis domain must have finite, distinct endpoints.");
  const expression = axis.type === "log" ? `ln(CASE WHEN ${value} > 0 THEN ${value} END)` : value;
  return `((${expression} - ${literal(lo)}) / ${literal(span)})`;
}

export function validatePolygon(input: Point[]): Point[] {
  const polygon = input.filter((p, i) => !i || p.x !== input[i - 1].x || p.y !== input[i - 1].y);
  if (polygon.length > 1 && polygon[0].x === polygon.at(-1)!.x && polygon[0].y === polygon.at(-1)!.y) polygon.pop();
  if (polygon.length < 3) throw new Error("Draw a closed region with at least three distinct points.");
  if (polygon.length > 512) throw new Error("Selections support at most 512 lasso vertices. Draw a shorter outline.");
  polygon.forEach((p) => {
    literal(p.x);
    literal(p.y);
  });
  // Self intersections have a deliberate even-odd meaning. Reject only fully
  // collinear outlines (signed area alone would reject valid figure eights).
  if (!hasSelectableArea(polygon)) throw new Error("The outline has no selectable area.");
  return polygon;
}

export function hasSelectableArea(polygon: Point[]): boolean {
  if (polygon.length < 3) return false;
  const a = polygon[0];
  // A trimmed crossing can land almost exactly on the next sampled vertex.
  // Use a long baseline so two nearby samples don't make a full loop look collinear.
  let b = a;
  let longest = 0;
  for (const p of polygon) {
    const squared = (p.x - a.x) ** 2 + (p.y - a.y) ** 2;
    if (squared > longest) {
      longest = squared;
      b = p;
    }
  }
  return polygon.some((p) => Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) > boundaryEpsilon);
}

// A point on the edge (null) follows the ring's boundary rule instead of toggling parity.
function crossesRay(point: Point, a: Point, b: Point, tolerance?: number): boolean | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (
    point.y >= Math.min(a.y, b.y) - boundaryEpsilon &&
    point.y <= Math.max(a.y, b.y) + boundaryEpsilon &&
    point.x >= Math.min(a.x, b.x) - boundaryEpsilon &&
    point.x <= Math.max(a.x, b.x) + boundaryEpsilon &&
    Math.abs((point.x - a.x) * dy - (point.y - a.y) * dx) <= (tolerance ?? boundaryEpsilon * Math.hypot(dx, dy))
  )
    return null;
  return a.y > point.y !== b.y > point.y && point.x < (dx * (point.y - a.y)) / dy + a.x;
}

export function containsPoint(point: Point, polygon: Point[], includeBoundary = true): boolean {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  let inside = false;
  for (let i = 0; i < polygon.length; i++) {
    const crossing = crossesRay(point, polygon[i], polygon[(i + 1) % polygon.length]);
    if (crossing === null) return includeBoundary;
    if (crossing) inside = !inside;
  }
  return inside;
}

export function selectsPoint(point: Point, region: Pick<ChartSelection, "polygon" | "holes" | "inverted">): boolean {
  return (
    point.x >= 0 &&
    point.x <= 1 &&
    point.y >= 0 &&
    point.y <= 1 &&
    (containsPoint(point, region.polygon) && !region.holes?.some((hole) => containsPoint(point, hole, false))) !==
      Boolean(region.inverted)
  );
}

// During a drag, thousands of marks share one outline. Index edges by the horizontal
// bands they touch, including the boundary tolerance on either side of a band seam.
export function ringHitTest(polygon: Point[], includeBoundary: boolean, minY = 0, height = 1) {
  type Edge = { a: Point; b: Point; tolerance: number };
  const count = Math.min(64, Math.max(1, polygon.length));
  const bands = Array.from({ length: count }, (): Edge[] => []);
  const band = (y: number) => Math.max(0, Math.min(count - 1, Math.floor(((y - minY) / height) * count)));
  let left = Infinity,
    right = -Infinity,
    bottom = Infinity,
    top = -Infinity;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    left = Math.min(left, a.x - boundaryEpsilon);
    right = Math.max(right, a.x + boundaryEpsilon);
    bottom = Math.min(bottom, a.y - boundaryEpsilon);
    top = Math.max(top, a.y + boundaryEpsilon);
    const edge = { a, b, tolerance: boundaryEpsilon * Math.hypot(b.x - a.x, b.y - a.y) };
    const first = band(Math.min(a.y, b.y) - boundaryEpsilon);
    const last = band(Math.max(a.y, b.y) + boundaryEpsilon);
    for (let j = first; j <= last; j++) bands[j].push(edge);
  }
  // A small brush usually misses most marks. Reject those before walking its edges.
  return (point: Point) => {
    if (point.x < left || point.x > right || point.y < bottom || point.y > top) return false;
    let inside = false;
    for (const edge of bands[band(point.y)]) {
      const crossing = crossesRay(point, edge.a, edge.b, edge.tolerance);
      if (crossing === null) return includeBoundary;
      if (crossing) inside = !inside;
    }
    return inside;
  };
}

export function markHitTest(region: Pick<ChartSelection, "polygon" | "holes" | "inverted">) {
  const outer = ringHitTest(region.polygon, true);
  const holes = region.holes?.map((hole) => ringHitTest(hole, false)) ?? [];
  const inverted = Boolean(region.inverted);
  return (point: Point) => {
    if (!(point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1)) return false;
    if (!outer(point)) return inverted;
    for (const hole of holes) {
      if (hole(point)) return inverted;
    }
    return !inverted;
  };
}

type SelectionGeometry = Pick<ChartSelection, "x" | "y" | "polygon" | "holes" | "inverted">;
const sqlKey = (key: string | null) => (key === null ? "NULL::VARCHAR" : quoteSqlString(key));

export function chartValueSQL(field: string, kind: "number" | "time"): string {
  return kind === "time" ? `epoch_ms(TRY_CAST(${field} AS TIMESTAMP))` : `TRY_CAST(${field} AS DOUBLE)`;
}

type SQLRegion = SelectionGeometry & { series?: SeriesSelection; groupName?: string };

export function selectionSQL(sourceSQL: string, area: SQLRegion | SQLRegion[]): string {
  return drawingRowsSQL(sourceSQL, Array.isArray(area) ? area : [area], false);
}

// Exact counts for reduced plots. Keep any source LIMIT inside the scan.
export function selectionCountSQL(sourceSQL: string, regions: SQLRegion[], boundary?: ScatterBounds[]): string {
  const seriesRegion = regions.find((region) => region.series);
  if (boundary?.length) {
    // The full grid already accounts for all other cells. Restrict the input
    // before applying a polygon test, and skip edges outside these Y ranges.
    const { x, y, series } = seriesRegion ?? regions[0];
    const time = series?.kind === "scatter" && series.xKind === "time";
    const vx = chartValueSQL(`observation.${identifier(x.field)}`, time ? "time" : "number");
    const vy = chartValueSQL(`observation.${identifier(y.field)}`, "number");
    const filter = scatterBoundsSQL(boundary, time ? `CAST(${vx} AS DOUBLE)` : vx, vy);
    const input = `SELECT observation.* FROM (${sourceSQL.trim().replace(/;+\s*$/, "")}) AS observation WHERE ${filter}`;
    const bands = boundary.map(([, , lo, hi]) => [normalize(lo, y), normalize(hi, y)] as const);
    return `SELECT count(*) AS count FROM (${drawingRowsSQL(input, regions, false, bands)}) AS selected_rows`;
  }
  return `SELECT count(*) AS count FROM (${selectionSQL(sourceSQL, regions)}) AS selected_rows`;
}

export function clusteredRowsSQL(sourceSQL: string, regions: SQLRegion[]): string {
  return drawingRowsSQL(
    sourceSQL,
    regions.filter((region) => region.groupName),
    true
  );
}

type Bands = (readonly [number, number])[];

function drawingRowsSQL(sourceSQL: string, regions: SQLRegion[], grouped: boolean, bands?: Bands): string {
  const input = `(${sourceSQL.trim().replace(/;+\s*$/, "")})`;
  function project(columns: string, from: string, predicates: string[]) {
    if (!grouped) return `SELECT ${columns} FROM ${from} WHERE ${predicates.join(" OR ") || "FALSE"}`;
    const cases = predicates.map((predicate, i) => `WHEN ${predicate} THEN ${quoteSqlString(regions[i].groupName!)}`);
    const cluster = cases.length ? `CASE ${cases.join("\n")} ELSE NULL END` : "NULL::VARCHAR";
    // Put the label first so DuckDB disambiguates an existing input column called cluster.
    return `SELECT ${cluster} AS cluster, ${columns} FROM ${from}`;
  }
  let from = `${input} AS observation`;
  if (!regions.length) return project("observation.*", from, []);
  // Every outline is bound to the same plot.
  const { series, x, y } = regions.find((region) => region.series) ?? regions[0];
  if (!series)
    return project(
      "observation.*",
      from,
      regions.map((r) => selectionPredicate(r, undefined, undefined, bands))
    );
  const field = identifier(x.field);
  if (series.kind === "bar") {
    const first = (series.aggregation ?? "first") === "first";
    const row = first ? "numbered.original_row" : "observation";
    const category = `CAST(${row}.${field} AS VARCHAR)`;
    const group = series.color === null ? "NULL::VARCHAR" : `CAST(${row}.${identifier(series.color)} AS VARCHAR)`;
    const finite = `isfinite(TRY_CAST(${row}.${identifier(y.field)} AS DOUBLE))`;
    function barHit(keys: Set<string>) {
      if (!keys.size) return "FALSE";
      return `EXISTS (SELECT 1 FROM (VALUES ${[...keys].join(", ")}) AS hit(category, series)
        WHERE hit.category IS NOT DISTINCT FROM ${category} AND hit.series IS NOT DISTINCT FROM ${group})`;
    }
    const keys = regions.map((region) => {
      if (region.series?.kind !== "bar") throw new Error("Expected a bar selection.");
      return region.series.keys.map(([category, group]) => `(${sqlKey(category)}, ${sqlKey(group)})`);
    });
    if (!first) {
      const selectedKeys = grouped ? keys : [keys.flat()];
      return project(
        "observation.*",
        from,
        selectedKeys.map((hits) => {
          const hit = barHit(new Set(hits));
          return series.aggregation === "count" ? hit : `(${finite} AND ${hit})`;
        })
      );
    }
    const numbered = `(SELECT struct_pack(*COLUMNS(*)) AS original_row, row_number() OVER () AS ord FROM ${input} AS src) AS numbered`;
    const rank = `row_number() OVER (PARTITION BY ${category}, ${group} ORDER BY numbered.ord)`;
    if (!grouped) {
      return `SELECT original_row.* FROM (SELECT numbered.original_row FROM ${numbered}
        WHERE ${barHit(new Set(keys.flat()))} QUALIFY ${rank} = 1) AS chosen
        WHERE isfinite(TRY_CAST(chosen.original_row.${identifier(y.field)} AS DOUBLE))`;
    }
    // A bar represents the first source row for its key. Keep duplicates in the output with a NULL label.
    const ranked = `(SELECT numbered.*, ${rank} AS bar_rank FROM ${numbered}) AS numbered`;
    const predicates = keys.map((hits) => `bar_rank = 1 AND ${finite} AND ${barHit(new Set(hits))}`);
    return project("original_row.*", ranked, predicates) + " ORDER BY numbered.ord";
  }

  let xValue: string;
  if (series.xKind === "category") {
    if (!series.categories.length) return project("observation.*", from, []);
    const offset = x.domain[0] + 0.5;
    const categories = series.categories;
    let positions = categories.map((_, i) => i);
    if (regions.every((r) => r.series?.kind === "scatter" && r.series.boxes !== undefined)) {
      // Only include category keys that occur in a selected X range.
      const changes = new Int32Array(categories.length + 1);
      for (const { series: brush } of regions) {
        if (brush?.kind !== "scatter" || !brush.boxes) continue;
        for (const [xmin, xmax] of brush.boxes) {
          const start = Math.max(0, Math.ceil(xmin - offset));
          const end = Math.min(categories.length - 1, Math.floor(xmax - offset));
          if (start <= end) {
            changes[start]++;
            changes[end + 1]--;
          }
        }
      }
      let active = 0;
      positions = positions.filter((i) => {
        active += changes[i];
        return active > 0;
      });
      if (!positions.length) return project("observation.*", from, []);
    }
    const values = positions.map((i) => `(${sqlKey(categories[i])}, ${literal(offset + i)})`).join(", ");
    from += ` ${grouped ? "LEFT JOIN" : "JOIN"} (VALUES ${values}) AS visible_category(label, position)
      ON visible_category.label IS NOT DISTINCT FROM CAST(observation.${field} AS VARCHAR)`;
    xValue = "visible_category.position";
  } else {
    xValue = chartValueSQL(`observation.${field}`, series.xKind);
  }
  const yValue = chartValueSQL(`observation.${identifier(y.field)}`, "number");
  // Brush bounds use the same numeric coordinates as the plot, including epoch milliseconds.
  const vx = series.xKind === "time" ? `CAST(${xValue} AS DOUBLE)` : xValue;
  const domain = scatterBoundsSQL([[...x.domain, ...y.domain]], vx, yValue);
  const timestamp = series.xKind === "time" ? `observation.${field}` : undefined;
  // Drawings made before and after a resize may have different grids.
  if (series.kind === "scatter" && series.mask && regions.length > 1) {
    const grid = series.mask;
    const sameAxis = (a: Axis, b: Axis) =>
      a.field === b.field && a.type === b.type && a.domain.every((value, i) => value === b.domain[i]);
    const layers = regions.flatMap((r) => {
      const s = r.series;
      if (
        s?.kind !== "scatter" ||
        s.xKind !== series.xKind ||
        s.mask?.columns !== grid.columns ||
        s.mask.rows !== grid.rows ||
        !sameAxis(r.x, x) ||
        !sameAxis(r.y, y)
      )
        return [];
      return [{ mask: s.mask, exclude: s.excludeBoxes }];
    });
    if (layers.length === regions.length) {
      const cell = scatterCellSQL(grid, x, y, vx, yValue);
      if (!grouped) {
        const predicate = maskPredicate(layers, cell, domain, { x, y, vx, vy: yValue, timestamp });
        return project("observation.*", from, [predicate]);
      }
      if (layers.length <= 26) {
        const cluster = maskCluster(
          layers,
          regions.map((r) => r.groupName!),
          cell,
          domain
        );
        return `SELECT ${cluster} AS cluster, observation.* FROM ${from}`;
      }
    }
  }
  const predicates = regions.map((r) => {
    if (r.series?.kind === "scatter" && r.series.boxes) {
      const { mask, excludeBoxes } = r.series;
      if (mask) {
        const cell = scatterCellSQL(mask, r.x, r.y, vx, yValue);
        const filter = grouped ? undefined : { x: r.x, y: r.y, vx, vy: yValue, timestamp };
        return maskPredicate([{ mask, exclude: excludeBoxes }], cell, domain, filter);
      }
      const hit = scatterBoundsSQL(r.series.boxes, vx, yValue);
      if (!excludeBoxes) return hit;
      return `(${domain} AND NOT ${hit})`;
    }
    const filter =
      !grouped && series.kind === "line" && series.xKind !== "category" ? { vx, vy: yValue, timestamp } : undefined;
    return selectionPredicate(r, normalizedSQL(x, xValue), normalizedSQL(y, yValue), bands, filter);
  });
  return project("observation.*", from, predicates);
}

function scatterBoundsSQL(boxes: ScatterBounds[], x: string, y: string): string {
  if (!boxes.length) return "FALSE";
  const range = (field: string, lo: number, hi: number) =>
    lo === hi
      ? `${field} = ${literal(lo)}::DOUBLE`
      : `${field} BETWEEN ${literal(lo)}::DOUBLE AND ${literal(hi)}::DOUBLE`;
  function filter(cells: ScatterBounds[]): string {
    // The enclosure splits along gaps between rows or columns of bins.
    // Recover a balanced split so each observation checks just one branch.
    if (cells.length > 8) {
      for (const axis of [0, 2] as const) {
        const sorted = [...cells].sort((a, b) => a[axis] - b[axis]);
        const mid = sorted.length / 2;
        let split = 0;
        let end = -Infinity;
        for (let i = 1; i < sorted.length; i++) {
          end = Math.max(end, sorted[i - 1][axis + 1]);
          if (end < sorted[i][axis] && Math.abs(mid - i) < Math.abs(mid - split)) split = i;
        }
        if (Math.abs(mid - split) > mid / 2) continue;
        const before = filter(sorted.slice(0, split));
        const after = filter(sorted.slice(split));
        return `(CASE WHEN ${axis === 0 ? x : y} < ${literal(sorted[split][axis])}::DOUBLE THEN ${before} ELSE ${after} END)`;
      }
    }
    return (
      "(" +
      cells.map(([xmin, xmax, ymin, ymax]) => `(${range(x, xmin, xmax)} AND ${range(y, ymin, ymax)})`).join(" OR ") +
      ")"
    );
  }
  if (boxes.length <= 8) return filter(boxes);
  // Many isolated points are an equality lookup. A fragmented brush can also have range boxes.
  const points = boxes.filter(([x0, x1, y0, y1]) => x0 === x1 && y0 === y1);
  const ranges = boxes.filter(([x0, x1, y0, y1]) => x0 !== x1 || y0 !== y1);
  const parts: string[] = [];
  if (points.length) {
    const values = points.map(([x0, , y0]) => `(${literal(x0)}::DOUBLE, ${literal(y0)}::DOUBLE)`);
    parts.push(`(${x}, ${y}) IN (VALUES ${values.join(", ")})`);
  }
  if (ranges.length) parts.push(filter(ranges));
  return "(" + parts.join(" OR ") + ")";
}

type Segment = readonly [Point, Point];

// Index edges by height as in ringHitTest. DuckDB can evaluate this scalar
// expression in batches without joining distinct source points to the lasso.
function ringPredicateSQL(segments: Segment[], x: string, y: string, lo: number, hi: number) {
  if (!segments.length || lo > hi) return "FALSE";
  const height = hi - lo || 1;
  // Bound repetition of long edges in the generated SQL, including zigzags.
  const coverage = segments.reduce((sum, [a, b]) => sum + Math.min(1, Math.abs(a.y - b.y) / height), 0);
  const count = Math.min(64, Math.ceil(segments.length / 4), Math.floor(segments.length / coverage));
  const bins: number[][][] = Array.from({ length: count }, () => []);
  const band = (v: number) => Math.min(count - 1, Math.max(0, Math.floor(((v - lo) / height) * count)));
  for (const [a, b] of segments) {
    const first = band(Math.min(a.y, b.y) - boundaryEpsilon);
    const last = band(Math.max(a.y, b.y) + boundaryEpsilon);
    const edge = [a.x, a.y, b.x, b.y];
    for (let i = first; i <= last; i++) bins[i].push(edge);
  }
  const index =
    count === 1
      ? "1"
      : `1 + least(${count - 1}, greatest(0, floor((${y} - ${literal(lo)}) / ${literal(height)} * ${count})))::INTEGER`;
  const edges = `('${JSON.stringify(bins)}'::DOUBLE[4][][])[${index}]`;
  // A boundary contributes more than all possible crossings in the opposite
  // direction. Clamp a negative sum to -1 so every boundary wins the parity test.
  return `(greatest(-1, coalesce(list_sum(list_transform(${edges}, lambda e: CASE
    WHEN ${x} BETWEEN least(e[1],e[3])-${boundaryEpsilon} AND greatest(e[1],e[3])+${boundaryEpsilon}
      AND ${y} BETWEEN least(e[2],e[4])-${boundaryEpsilon} AND greatest(e[2],e[4])+${boundaryEpsilon}
      AND abs((${x}-e[1])*(e[4]-e[2]) - (${y}-e[2])*(e[3]-e[1]))
        <= ${boundaryEpsilon} * sqrt(pow(e[4]-e[2],2) + pow(e[3]-e[1],2)) THEN -${segments.length + 1}
    WHEN (e[2] > ${y}) <> (e[4] > ${y})
      AND ${x} < (e[3]-e[1])*(${y}-e[2])/nullif(e[4]-e[2],0)+e[1] THEN 1
    ELSE 0 END)), 0)) % 2 <> 0)`;
}

// Custom Mosaic clients can reuse this predicate with an "observation" alias.
export function selectionPredicate(
  selection: SelectionGeometry,
  x = coordinateSQL(selection.x),
  y = coordinateSQL(selection.y),
  bands?: Bands,
  filter?: { vx: string; vy: string; timestamp?: string }
): string {
  const polygon = validatePolygon(selection.polygon);
  const xs = polygon.map((p) => p.x);
  const ys = polygon.map((p) => p.y);
  const xmin = Math.min(...xs) - boundaryEpsilon,
    xmax = Math.max(...xs) + boundaryEpsilon;
  const ymin = Math.min(...ys) - boundaryEpsilon,
    ymax = Math.max(...ys) + boundaryEpsilon;
  const segments = [polygon, ...(selection.holes ?? []).map(validatePolygon)].flatMap((ring) =>
    ring.map((a, i) => [a, ring[(i + 1) % ring.length]] as const)
  );
  const relevant = bands
    ? segments.filter(([a, b]) =>
        bands.some(
          ([lo, hi]) => Math.min(a.y, b.y) <= hi + boundaryEpsilon && Math.max(a.y, b.y) >= lo - boundaryEpsilon
        )
      )
    : segments;
  const lo = Math.max(0, ymin),
    hi = Math.min(1, ymax);
  const hit = ringPredicateSQL(relevant, x, y, lo, hi);
  // Only observations visible in the selected analytical domain qualify.
  const inside = `(${x} BETWEEN ${literal(Math.max(0, xmin))} AND ${literal(Math.min(1, xmax))}
    AND ${y} BETWEEN ${literal(lo)} AND ${literal(hi)} AND ${hit})`;
  if (selection.inverted) return `(${x} BETWEEN 0 AND 1 AND ${y} BETWEEN 0 AND 1 AND NOT ${inside})`;
  if (!filter) return inside;
  // Give DuckDB native column ranges for pruning. The normalized polygon
  // remains authoritative, including its holes and boundary tolerance.
  const bounds = [
    axisFilter(selection.x, filter.vx, Math.max(0, xmin), Math.min(1, xmax), 1, filter.timestamp),
    axisFilter(selection.y, filter.vy, lo, hi, 1),
    inside,
  ];
  return `(${bounds.filter(Boolean).join(" AND ")})`;
}

export function readSelection(value: unknown): ChartSelection | null {
  if (typeof value !== "string") return null;
  return validateSelection(JSON.parse(value));
}

export function readSelections(value: unknown): ChartSelection[] {
  if (typeof value !== "string") return [];
  const parsed = JSON.parse(value);
  return Array.isArray(parsed) ? parsed.map(validateSelection) : [validateSelection(parsed)];
}

export function serializeSelections(regions: ChartSelection[]) {
  if (!regions.length) return null;
  return JSON.stringify(regions.length === 1 ? regions[0] : regions);
}

function validateSelection(s: ChartSelection): ChartSelection {
  if (
    !s ||
    (s.version !== 1 && s.version !== 2) ||
    (s.version === 1 && s.series !== undefined) ||
    (s.version === 2 && !validSeries(s.series)) ||
    s.semantics !== "observations" ||
    s.policy !== "live" ||
    typeof s.sourceRevision !== "string" ||
    typeof s.sourceSQL !== "string" ||
    typeof s.sourceId !== "string" ||
    typeof s.drawingId !== "string" ||
    typeof s.chartId !== "string" ||
    (s.groupName !== undefined && (typeof s.groupName !== "string" || !s.groupName.trim())) ||
    (s.inverted !== undefined && typeof s.inverted !== "boolean") ||
    ![s.x, s.y].every(
      (axis) =>
        axis &&
        typeof axis.field === "string" &&
        ["linear", "log"].includes(axis.type) &&
        Array.isArray(axis.domain) &&
        axis.domain.length === 2 &&
        axis.domain.every((n) => Number.isFinite(n) && (axis.type !== "log" || n > 0)) &&
        axis.domain[0] !== axis.domain[1]
    ) ||
    !Array.isArray(s.polygon)
  )
    throw new Error("This saved selection is not supported.");
  s.polygon = validatePolygon(s.polygon);
  if (s.holes !== undefined) s.holes = s.holes.map(validatePolygon);
  if (s.strokeBand !== undefined) {
    const band = s.strokeBand;
    const point = (p: Point) => p && Number.isFinite(p.x) && Number.isFinite(p.y);
    if (
      !band ||
      !Number.isFinite(band.width) ||
      band.width <= 0 ||
      !Array.isArray(band.path) ||
      band.path.length < 2 ||
      band.path.length > 512 ||
      !band.path.every(point) ||
      !Array.isArray(band.frame) ||
      band.frame.length !== 3 ||
      !band.frame.every(point)
    )
      throw new Error("This saved stroke selection is not supported.");
  }
  if (
    s.outline &&
    (typeof s.outline.color !== "string" ||
      !Number.isFinite(s.outline.width) ||
      s.outline.width <= 0 ||
      !Number.isFinite(s.outline.opacity) ||
      s.outline.opacity < 0 ||
      s.outline.opacity > 1 ||
      !["draw", "solid", "dashed", "dotted"].includes(s.outline.dash))
  )
    throw new Error("This saved chart outline is not supported.");
  coordinateSQL(s.x);
  coordinateSQL(s.y);
  return s;
}

function validSeries(series: SeriesSelection | undefined): boolean {
  if (
    series?.kind === "scatter" &&
    series.mask !== undefined &&
    (!series.boxes || series.xKind === "category" || !validScatterMask(series.mask))
  )
    return false;
  if (
    series?.kind === "scatter" &&
    series.excludeBoxes !== undefined &&
    (typeof series.excludeBoxes !== "boolean" || !series.boxes || series.xKind === "category")
  )
    return false;
  const isKey = (key: unknown) => key === null || typeof key === "string";
  if (series?.kind === "bar") {
    return (
      isKey(series.color) &&
      typeof series.stacked === "boolean" &&
      (series.aggregation === undefined || barAggregations.includes(series.aggregation)) &&
      Array.isArray(series.keys) &&
      series.keys.every((key) => Array.isArray(key) && key.length === 2 && key.every(isKey))
    );
  }
  if (
    series?.kind === "scatter" &&
    series.boxes !== undefined &&
    (!Array.isArray(series.boxes) ||
      !series.boxes.every(
        (box) =>
          Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) && box[0] <= box[1] && box[2] <= box[3]
      ))
  )
    return false;
  return (
    (series?.kind === "line" || series?.kind === "scatter") &&
    (series.xKind === "time" ||
      series.xKind === "number" ||
      (series.xKind === "category" && Array.isArray(series.categories) && series.categories.every(isKey)))
  );
}
