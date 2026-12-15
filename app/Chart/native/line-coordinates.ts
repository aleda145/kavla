import type { ChartRowsRelation } from "../../SQLTextArea/selected-area";
import type { ChartData } from "./chart-data.ts";
import type { Coordinates } from "./scatter-coordinates.ts";
import { domain, pointBudget } from "./planner.ts";
import { markHitTest, normalize, type Axis, type ChartSelection } from "./selection.ts";

export function timeLabel(ms: number, time: NonNullable<Coordinates["time"]>, index: number) {
  const micros = time.micros?.[index] ?? 0;
  const iso = new Date(ms - (micros < 0 ? 1 : 0)).toISOString();
  if (time.date) return iso.slice(0, 10);
  const fraction = iso.slice(20, 23) + String((micros + 1000) % 1000).padStart(3, "0");
  return (iso.slice(0, 19).replace("T", " ") + "." + fraction).replace(/\.?0+$/, "");
}

// Keep the source order, including invalid positions. Compacting the arrays
// would join paths separated by a null, and sorting on X would hide backtracking.
export function coordinateLine(
  coords: Coordinates,
  fields: { x: string; y: string; xKind: "number" | "time" },
  grid: { columns: number; rows: number },
  width: number,
  sql: string,
  viewport?: Pick<ChartData, "x" | "y">
): ChartData | undefined {
  const { x: xs, y: ys } = coords;
  let xmin = Infinity,
    xmax = -Infinity,
    ymin = Infinity,
    ymax = -Infinity;
  let valid = 0,
    inView = 0,
    direction = 0,
    lineBacktracks = false;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i],
      y = ys[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      direction = 0;
      continue;
    }
    if (i && Number.isFinite(xs[i - 1]) && Number.isFinite(ys[i - 1])) {
      if (x > xs[i - 1]) direction |= 1;
      if (x < xs[i - 1]) direction |= 2;
      if (direction === 3) lineBacktracks = true;
    }
    valid++;
    if (!viewport || (x >= viewport.x.domain[0] && x <= viewport.x.domain[1])) inView++;
    xmin = Math.min(xmin, x);
    xmax = Math.max(xmax, x);
    ymin = Math.min(ymin, y);
    ymax = Math.max(ymax, y);
  }
  if (!valid || !Number.isFinite(xmax - xmin) || !Number.isFinite(ymax - ymin)) return;
  if (coords.time && (xmin < -62135596800000 || xmax >= 253402300800000)) return;
  const x: Axis = viewport?.x ?? {
    field: fields.x,
    type: "linear",
    domain: fields.xKind === "time" && xmin === xmax ? [xmin - 43200000, xmax + 43200000] : domain(xmin, xmax),
  };
  const y: Axis = viewport?.y ?? { field: fields.y, type: "linear", domain: domain(ymin, ymax) };

  // Match linePlot's M4 reduction per pixel column and uninterrupted run.
  // One extra column on each side keeps segments crossing the viewport.
  const pixels = Math.max(1, Math.floor(width));
  const keep = new Uint8Array(xs.length);
  const bins = new Map<number, { first: number; last: number; min: number; max: number }>();
  function flush() {
    for (const { first, last, min, max } of bins.values()) keep[first] = keep[last] = keep[min] = keep[max] = 1;
    bins.clear();
  }
  for (let i = 0; i < xs.length; i++) {
    if (!Number.isFinite(xs[i]) || !Number.isFinite(ys[i])) {
      if (bins.size) flush();
      continue;
    }
    const nx = normalize(xs[i], x);
    if (inView <= pointBudget && nx >= 0 && nx <= 1) {
      keep[i] = 1;
      continue;
    }
    const column = nx < 0 ? -1 : nx > 1 ? pixels + 1 : Math.floor(nx * pixels);
    const bin = bins.get(column);
    if (!bin) bins.set(column, { first: i, last: i, min: i, max: i });
    else {
      bin.last = i;
      if (ys[i] < ys[bin.min]) bin.min = i;
      if (ys[i] >= ys[bin.max]) bin.max = i;
    }
  }
  flush();

  const marks: ChartData["marks"] = [];
  let run = 0;
  const y0 = normalize(0, y);
  for (let i = 0; i < xs.length; i++) {
    if (!Number.isFinite(xs[i]) || !Number.isFinite(ys[i])) run++;
    if (!keep[i]) continue;
    // Extremely fragmented paths can defeat reduction. Keep the normal
    // bounded Arrow response for these instead of cloning millions of marks.
    if (marks.length >= 65536) return;
    const xValue = coords.time ? timeLabel(xs[i], coords.time, i) : String(xs[i]);
    marks.push({
      x: normalize(xs[i], x),
      y: normalize(ys[i], y),
      xValue,
      yValue: String(ys[i]),
      run,
      count: 1,
      group: null,
      colorValue: null,
      y0,
    });
  }
  return {
    kind: "line",
    xKind: fields.xKind,
    x,
    y,
    marks,
    lineBacktracks,
    inView,
    total: xs.length,
    valid,
    excluded: xs.length - valid,
    reduced: valid > pointBudget,
    categories: [],
    groups: [],
    stacked: false,
    plan: { ...grid, mode: "points", sql },
  };
}

// A line drawing selects observations, never interpolated segments or just
// the four visible representatives. A selection query removes gaps too.
export function lineMembership(
  data: ChartData,
  coords: Coordinates,
  relation: ChartRowsRelation,
  regions: ChartSelection[]
) {
  if (data.kind !== "line" || data.approximate || data.inView !== data.valid) return;
  const brushes = [];
  for (const region of regions) {
    if (relation.kind === "selection") {
      if (relation.drawingId && relation.drawingId !== region.drawingId) continue;
    } else if (!region.groupName) continue;
    if (
      region.series?.kind !== "line" ||
      region.series.xKind !== data.xKind ||
      region.x.field !== data.x.field ||
      region.y.field !== data.y.field ||
      region.x.type !== "linear" ||
      region.y.type !== "linear" ||
      region.x.domain.some((v, i) => v !== data.x.domain[i]) ||
      region.y.domain.some((v, i) => v !== data.y.domain[i])
    )
      return;
    brushes.push({ hit: markHitTest(region), label: region.groupName });
  }
  const selected = new Uint8Array(Math.ceil(coords.x.length / 8));
  const point = { x: 0, y: 0 };
  let count = 0;
  for (let i = 0; i < coords.x.length; i++) {
    point.x = normalize(coords.x[i], data.x);
    point.y = normalize(coords.y[i], data.y);
    for (const brush of brushes) {
      if (!brush.hit(point)) continue;
      if (relation.kind !== "cluster" || brush.label === relation.label) {
        selected[i >> 3] |= 1 << (i & 7);
        count++;
      }
      break;
    }
  }
  return { selected, count };
}
