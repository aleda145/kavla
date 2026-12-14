import type { ChartData } from "./chart-data.ts";
import type { Mark } from "./ScatterMarks";
import { normalize, type Axis, type ChartSelection, type Point, type ScatterBounds } from "./selection.ts";
import { selectionBounds } from "./geometry.ts";
import { scatterEnclosure } from "./scatter-enclosure.ts";
import { zoomCoordinates, type ScatterCoordinates } from "./scatter-coordinates.ts";
import { pointBudget } from "./planner.ts";

// Origin and span are fractions of the original scales, including for log axes.
export type ChartZoom = { x: number; y: number; k: number };
export const fullView: ChartZoom = { x: 0, y: 0, k: 1 };
export const maxChartZoom = 4096;

export function chartZoom(x: number, y: number, k: number, line: boolean): ChartZoom {
  // Equal wheel steps in and out can leave a few ulps above 1.
  if (k <= 1 + 1e-12) return fullView;
  const clamp = (n: number) => Math.max(0, Math.min(1 - 1 / k, n));
  return { x: clamp(x), y: line ? 0 : clamp(y), k };
}

// Keep fractional steps during a gesture so small trackpad events accumulate.
// Once settled, a view labeled 100% should use the exact overview grid.
export function settledZoom(view: ChartZoom) {
  return Math.round(view.k * 100) === 100 ? fullView : view;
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
  const overview = x === data.x && y === data.y;
  // A folded cache can be coarser than the requested grid. Widen the
  // displayed bins instead of leaving artificial gaps between their centers.
  const span = normalize(x.domain[1], data.x) - normalize(x.domain[0], data.x);
  const resolution = Math.min(1, span * (data.zoomGrid?.scale ?? 1));
  const columns = Math.max(1, Math.round(data.plan.columns * resolution));
  const rows = Math.max(1, Math.round(data.plan.rows * resolution));
  return rebinScatterCells(data, fine, x, y, columns, rows, overview);
}

export function rebinScatterCells(
  data: ChartData,
  fine: Mark[],
  x: Axis,
  y: Axis,
  columns: number,
  rows: number,
  overview: boolean
) {
  const cells = new Map<number, Mark>();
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
    if (!overview) (cell.cells ??= []).push(mark);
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
export function scatterZoom(full: ChartData, view: ChartZoom, previous?: ChartData, cache?: ScatterCoordinates) {
  const { x, y } = zoomAxes(full, view);
  const exact = cache && zoomCoordinates(cache, full, x, y);
  if (exact) return { plot: exact, density: Boolean(exact.inView), inView: exact.inView };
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
        const plot = { ...full, x, y, ...merged, zoomGrid: data.zoomGrid, approximate: true };
        return { plot, density: true, inView: merged.inView };
      }
    }
  }
  const plan = inside === 0 ? { ...data.plan, mode: "points" as const } : data.plan;
  const plot = reuse
    ? { ...full, x, y, marks, plan, inView, approximate: data.approximate, zoomGrid: data.zoomGrid }
    : null;
  return { plot, density, inView };
}

type Detail = { view: ChartZoom; data: ChartData };

function previewSource(full: ChartData, view: ChartZoom, detail: Detail | null): Detail {
  // An off-center zoom can move the new center outside the previous window.
  // Retain its marks in both directions as long as the windows still overlap.
  const overlaps = (a: ChartZoom, b: ChartZoom, axis: "x" | "y") =>
    a[axis] < b[axis] + 1 / b.k && b[axis] < a[axis] + 1 / a.k;
  if (detail && overlaps(view, detail.view, "x") && (full.kind === "line" || overlaps(view, detail.view, "y")))
    return detail;
  return { view: fullView, data: full };
}

export function zoomedPlot(full: ChartData, view: ChartZoom, detail: Detail | null) {
  if (view.k === 1) return full;
  const source = previewSource(full, view, detail);
  const { marks, plan, inView } = source.view === view ? source.data : previewZoom(source.data, view, source.view);
  // Input totals, exclusions and legend identities describe the whole chart.
  return {
    ...full,
    ...zoomAxes(full, view),
    marks,
    plan,
    inView,
    approximate: source.data.approximate,
    zoomGrid: source.data.zoomGrid,
  };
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

// Both the viewport query and saved boxes include their endpoints. Give the
// detail grid ownership of the seam, even for zero and fractional coordinates.
function adjacent(value: number, direction: -1 | 1) {
  if (value === 0) return direction * Number.MIN_VALUE;
  const number = new Float64Array([value]);
  const bits = new BigUint64Array(number.buffer);
  bits[0] += value > 0 === direction > 0 ? 1n : -1n;
  return number[0];
}

function outsideGrid(boxes: ScatterBounds[], grid: ChartData) {
  const [left, right] = grid.x.domain;
  const [bottom, top] = grid.y.domain;
  const result: ScatterBounds[] = [];
  for (const box of boxes) {
    const [x0, x1, y0, y1] = box;
    if (x1 < left || x0 > right || y1 < bottom || y0 > top) {
      result.push(box);
      continue;
    }
    if (x0 < left) result.push([x0, adjacent(left, -1), y0, y1]);
    if (x1 > right) result.push([adjacent(right, 1), x1, y0, y1]);
    const lo = Math.max(x0, left);
    const hi = Math.min(x1, right);
    if (y0 < bottom) result.push([lo, hi, y0, adjacent(bottom, -1)]);
    if (y1 > top) result.push([lo, hi, adjacent(top, 1), y1]);
  }
  return result;
}

// A moved outline can span several screens. Keep the bins under the pointer
// and fill in the rest of the outline from the full chart's cached grid.
export function commitDrawing(
  bound: ChartSelection,
  view: ChartZoom,
  full: ChartData,
  plot: ChartData,
  detail: Detail | null,
  pending: boolean
): ChartSelection {
  const area = projectDrawing(bound, view, full, true);
  const series = area.series;
  if (view.k === 1 || series?.kind !== "scatter" || !series.boxes) return area;

  let grid = plot;
  let boxes = series.boxes;
  const inside = { ...area, inverted: false };
  if (pending || !full.reduced) {
    // A zoom-out preview can show only a fraction of the requested window.
    // Use the entire snapshot that supplied it, including culled marks.
    const source = previewSource(full, view, detail);
    grid = source.data;
    boxes = scatterEnclosure(
      grid.marks,
      projectDrawing(inside, source.view, grid),
      grid.approximate ? grid.zoomGrid?.marks : undefined
    );
  } else {
    const extendsPastView = bound.polygon.some(
      ({ x, y }) =>
        (x < 0 && plot.x.domain[0] > full.x.domain[0]) ||
        (x > 1 && plot.x.domain[1] < full.x.domain[1]) ||
        (y < 0 && plot.y.domain[0] > full.y.domain[0]) ||
        (y > 1 && plot.y.domain[1] < full.y.domain[1])
    );
    if (!extendsPastView) return area;
    if (plot.approximate && plot.zoomGrid) {
      // Fine cells may straddle the viewport. Assign each visible cell to
      // its displayed bin and test only the remaining cells on their own grid.
      const source = detail?.data.zoomGrid === plot.zoomGrid ? detail : { view: fullView, data: full };
      grid = source.data;
      boxes = scatterEnclosure(
        plot.marks,
        { ...bound, inverted: false },
        plot.zoomGrid.marks,
        projectDrawing(inside, source.view, grid)
      );
    }
  }
  if (grid !== full) {
    const overview = scatterEnclosure(full.zoomGrid?.marks ?? full.marks, inside);
    boxes = boxes.concat(outsideGrid(overview, grid));
  }
  return { ...area, version: 2, series: { ...series, boxes } };
}
