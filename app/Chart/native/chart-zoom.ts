import type { ChartData } from "./chart-data.ts";
import type { Axis, ChartSelection, Point } from "./selection.ts";
import { selectionBounds } from "./geometry.ts";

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
