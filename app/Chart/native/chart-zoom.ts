import type { ChartData } from "./chart-data.ts";
import type { Mark } from "./ScatterMarks";
import { normalize, type Axis, type ChartSelection, type Point } from "./selection.ts";
import { selectionBounds } from "./geometry.ts";
import { pointBudget } from "./planner.ts";

// Origin and span are fractions of the original scales, including for log axes.
export type ChartZoom = { x: number; y: number; k: number };
export const fullView: ChartZoom = { x: 0, y: 0, k: 1 };
export const maxChartZoom = 4096;

export function chartZoom(x: number, y: number, k: number, line: boolean): ChartZoom {
  if (k <= 1) return fullView;
  const clamp = (n: number) => Math.max(0, Math.min(1 - 1 / k, n));
  return { x: clamp(x), y: line ? 0 : clamp(y), k };
}

export function zoomBy(view: ChartZoom, factor: number, line: boolean, anchor: Point) {
  const k = Math.min(maxChartZoom, Math.max(1, view.k * factor));
  if (k === view.k) return view;
  const shift = 1 / view.k - 1 / k;
  return chartZoom(view.x + anchor.x * shift, view.y + anchor.y * shift, k, line);
}

export function zoomToDrawing(area: ChartSelection, line: boolean) {
  const { left, right, bottom, top } = selectionBounds(area.polygon);
  const k = Math.min(maxChartZoom, 0.9 / Math.max(right - left, line ? 0 : top - bottom));
  return chartZoom((left + right - 1 / k) / 2, (bottom + top - 1 / k) / 2, k, line);
}

export function zoomAxes(data: ChartData, view: ChartZoom) {
  const axis = (a: Axis, start: number): Axis => {
    const [lo, hi] = a.domain;
    const value = (t: number) => {
      if (t <= 0) return lo;
      if (t >= 1) return hi;
      return a.type === "log" ? Math.exp(Math.log(lo) + t * (Math.log(hi) - Math.log(lo))) : lo + t * (hi - lo);
    };
    return { ...a, domain: [value(start), value(start + 1 / view.k)] };
  };
  return { x: axis(data.x, view.x), y: data.kind === "line" ? data.y : axis(data.y, view.y) };
}

// The overview grid aligns exactly with its subdivisions. For an arbitrary
// viewport, assign each fine cell to the midpoint of its observed range.
export function mergeScatterCells(data: ChartData, fine: Mark[], x = data.x, y = data.y) {
  const cells = new Map<number, Mark>();
  const overview = x === data.x && y === data.y;
  // A folded cache can be coarser than the requested grid. Widen the
  // displayed bins instead of leaving artificial gaps between their centers.
  const span = normalize(x.domain[1], data.x) - normalize(x.domain[0], data.x);
  const resolution = Math.min(1, span * (data.zoomGrid?.scale ?? 1));
  const columns = Math.max(1, Math.round(data.plan.columns * resolution));
  const rows = Math.max(1, Math.round(data.plan.rows * resolution));
  let inView = 0;
  for (const mark of fine) {
    const [left, right, bottom, top] = mark.bounds!;
    if (right < x.domain[0] || left > x.domain[1] || top < y.domain[0] || bottom > y.domain[1]) continue;
    const nx = overview ? mark.x : (normalize(left, x) + normalize(right, x)) / 2;
    const ny = overview ? mark.y : (normalize(bottom, y) + normalize(top, y)) / 2;
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) continue;
    const col = Math.min(columns - 1, Math.floor(nx * columns));
    const row = Math.min(rows - 1, Math.floor(ny * rows));
    const index = row * columns + col;
    let cell = cells.get(index);
    if (!cell) {
      cell = { x: (col + 0.5) / columns, y: (row + 0.5) / rows, count: 0, bounds: [left, right, bottom, top] };
      cells.set(index, cell);
    }
    inView += mark.count;
    cell.count += mark.count;
    const bounds = cell.bounds!;
    bounds[0] = Math.min(bounds[0], left);
    bounds[1] = Math.max(bounds[1], right);
    bounds[2] = Math.min(bounds[2], bottom);
    bounds[3] = Math.max(bounds[3], top);
    if (mark.groups) {
      cell.groups ??= [];
      for (const group of mark.groups) {
        const existing = cell.groups.find((g) => g.key === group.key);
        if (existing) existing.count += group.count;
        else cell.groups.push({ ...group });
      }
    }
  }
  const marks = [...cells.values()];
  for (const mark of marks) {
    mark.groups?.sort((a, b) => data.groups.indexOf(a.key) - data.groups.indexOf(b.key));
  }
  return { marks, inView, plan: { ...data.plan, columns, rows } };
}

// A density cell stores the actual extrema of its rows. Only reuse it if
// every row lands in the same new cell, without clipping or merging bins.
export function scatterZoom(full: ChartData, view: ChartZoom, previous?: ChartData) {
  const { x, y } = zoomAxes(full, view);
  const covers = (a: Axis, b: Axis) => a.domain[0] <= b.domain[0] && a.domain[1] >= b.domain[1];
  const data = previous && covers(previous.x, x) && covers(previous.y, y) ? previous : full;
  const { columns, rows, mode } = data.plan;
  const bin = (v: number, axis: Axis, size: number) =>
    Math.min(size - 1, Math.max(0, Math.floor(normalize(v, axis) * size)));
  const occupied = new Set<number>();
  const marks: ChartData["marks"] = [];
  const y0 = normalize(y.type === "log" ? y.domain[0] : 0, y);
  let inside = 0;
  let clipped = false;
  let split = false;
  for (const mark of data.marks) {
    if (!mark.bounds) throw new Error("Missing scatter mark bounds.");
    const [left, right, bottom, top] = mark.bounds;
    if (right < x.domain[0] || left > x.domain[1] || top < y.domain[0] || bottom > y.domain[1]) continue;
    if (left < x.domain[0] || right > x.domain[1] || bottom < y.domain[0] || top > y.domain[1]) {
      clipped = true;
      continue;
    }
    inside += mark.count;
    if (clipped || split) continue;
    if (mode === "points") {
      marks.push({ ...mark, x: normalize(left, x), y: normalize(bottom, y), y0 });
      continue;
    }
    const col = bin(left, x, columns);
    const row = bin(bottom, y, rows);
    const index = row * columns + col;
    if (col !== bin(right, x, columns) || row !== bin(top, y, rows) || occupied.has(index)) {
      split = true;
      continue;
    }
    occupied.add(index);
    const cell = { ...mark, x: (col + 0.5) / columns, y: (row + 0.5) / rows };
    // Zoom queries assign color IDs in legend order. The overview uses frequency.
    if (cell.groups)
      cell.groups = [...cell.groups].sort((a, b) => full.groups.indexOf(a.key) - full.groups.indexOf(b.key));
    marks.push(cell);
  }
  // Whole cells alone can prove that point labels won't be needed, even
  // when the viewport clips other cells and the exact count is pending.
  const density = inside > pointBudget;
  const inView = clipped ? null : inside;
  const reuse = !clipped && !split && (density || inside === 0 || mode === "points");
  if (!reuse && data.zoomGrid) {
    const span = normalize(x.domain[1], data.x) - normalize(x.domain[0], data.x);
    if (span + 1e-12 >= 1 / Math.max(2, data.zoomGrid.scale)) {
      const merged = mergeScatterCells(data, data.zoomGrid.marks, x, y);
      // Sparse windows still get individual points with original labels.
      if (merged.inView > pointBudget) {
        const plot = { ...full, x, y, ...merged, approximate: true };
        return { plot, density: true, inView: merged.inView };
      }
    }
  }
  const plan = inside === 0 ? { ...data.plan, mode: "points" as const } : data.plan;
  const plot = reuse ? { ...full, x, y, marks, plan, inView } : null;
  return { plot, density, inView };
}

export function zoomedPlot(full: ChartData, view: ChartZoom, detail: { view: ChartZoom; data: ChartData } | null) {
  if (view.k === 1) return full;
  // An off-center zoom can move the new center outside the previous window.
  // Retain its marks in both directions as long as the windows still overlap.
  const overlaps = (a: ChartZoom, b: ChartZoom, axis: "x" | "y") =>
    a[axis] < b[axis] + 1 / b.k && b[axis] < a[axis] + 1 / a.k;
  const useDetail =
    detail && overlaps(view, detail.view, "x") && (full.kind === "line" || overlaps(view, detail.view, "y"));
  const { marks, plan, inView } =
    detail?.view === view
      ? detail.data
      : useDetail
        ? previewZoom(detail.data, view, detail.view)
        : previewZoom(full, view);
  // Input totals, exclusions and legend identities describe the whole chart.
  return { ...full, ...zoomAxes(full, view), marks, plan, inView };
}

// Reproject the last marks immediately while the new grid is being computed.
export function previewZoom(data: ChartData, view: ChartZoom, previous = fullView) {
  const k = view.k / previous.k;
  const ky = data.kind === "line" ? 1 : k;
  const left = (view.x - previous.x) * previous.k;
  const bottom = (view.y - previous.y) * previous.k;
  const density = data.plan.mode === "density";
  const plan = density ? { ...data.plan, columns: data.plan.columns / k, rows: data.plan.rows / k } : data.plan;
  const dx = density ? 0.5 / plan.columns : 0;
  const dy = density ? 0.5 / plan.rows : 0;
  const marks = [];
  let visibleRows = 0;
  for (const mark of data.marks) {
    const x = (mark.x - left) * k;
    const y = (mark.y - bottom) * ky;
    // Keep line neighbors for segments that cross either edge.
    if (data.kind === "scatter" && (x < -dx || x > 1 + dx || y < -dy || y > 1 + dy)) continue;
    if (x >= 0 && x <= 1 && y >= 0 && y <= 1) visibleRows += mark.count;
    marks.push({ ...mark, x, y });
  }
  // A previous detail query may only cover part of the new viewport.
  return { marks, plan, inView: data.reduced || previous.k > 1 ? null : visibleRows };
}

// Saved outlines always use the full chart. Only the displayed copy moves with the viewport.
// Scatter boxes are already in source coordinates and must never be rescaled.
export function projectDrawing(area: ChartSelection, view: ChartZoom, data: ChartData, toFull = false): ChartSelection {
  if (view.k === 1) return area;
  const ky = data.kind === "line" ? 1 : view.k;
  const transform = ({ x, y }: Point) =>
    toFull ? { x: view.x + x / view.k, y: view.y + y / ky } : { x: (x - view.x) * view.k, y: (y - view.y) * ky };
  const band = area.strokeBand;
  return {
    ...area,
    x: data.x,
    y: data.y,
    polygon: area.polygon.map(transform),
    holes: area.holes?.map((ring) => ring.map(transform)),
    ...(band && {
      strokeBand: {
        ...band,
        frame: [transform(band.frame[0]), transform(band.frame[1]), transform(band.frame[2])],
      },
    }),
  };
}
