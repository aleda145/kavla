import { group, scaleLinear, scaleLog, line, scaleBand, quadtree } from "d3";
import {
  containsPoint,
  hasSelectableArea,
  normalize,
  selectsPoint,
  markHitTest,
  ringHitTest,
  type Axis,
  type ChartSelection,
  type Point,
  type ScatterBounds,
  type SeriesSelection,
} from "./selection.ts";
import type { Mark } from "./ScatterMarks";
import type { ChartData } from "./chart-data";
import { scatterMembership } from "./scatter-enclosure.ts";
import { scatterMask } from "./scatter-mask.ts";

// Bar SQL produces one mark per category and original color, even for "Other".
const barIndexes = new WeakMap<ChartData, Map<string | null, Map<string | null, Mark>>>();

function barIndex(data: ChartData) {
  const cached = barIndexes.get(data);
  if (cached) return cached;
  const index = new Map<string | null, Map<string | null, Mark>>();
  for (const mark of data.marks) {
    const color = mark.colorValue ?? null;
    if (!index.has(color)) index.set(color, new Map());
    index.get(color)!.set(mark.xValue ?? null, mark);
  }
  barIndexes.set(data, index);
  return index;
}

// A rebinned cell can straddle two saved ranges with its midpoint in the gap.
// Highlight overlapping cells. For individual points this is exact containment.
function scatterHitTest(data: ChartData, boxes: ScatterBounds[]) {
  const hit = (mark: Mark, [left, right, bottom, top]: ScatterBounds) => {
    const [xmin, xmax, ymin, ymax] = mark.bounds!;
    return xmax >= left && xmin <= right && ymax >= bottom && ymin <= top;
  };
  if (boxes.length <= 8) return (mark: Mark) => boxes.some((box) => hit(mark, box));

  // The index holds cell centers. Include the half-cell around each search
  // range, then check the actual data extrema to discard empty margins.
  const density = data.plan.mode === "density";
  const dx = density ? 0.5 / data.plan.columns : 0;
  const dy = density ? 0.5 / data.plan.rows : 0;
  const index = quadtree<Mark>()
    .x((mark) => (density ? mark.x : normalize(mark.bounds![0], data.x)))
    .y((mark) => (density ? mark.y : normalize(mark.bounds![2], data.y)))
    .addAll(data.marks);
  const selected = new Set<Mark>();
  for (const box of boxes) {
    const left = normalize(box[0], data.x) - dx,
      right = normalize(box[1], data.x) + dx;
    const bottom = normalize(box[2], data.y) - dy,
      top = normalize(box[3], data.y) + dy;
    index.visit((node, x0, y0, x1, y1) => {
      if (x1 < left || x0 > right || y1 < bottom || y0 > top) return true;
      if (!node.length) {
        do {
          if (hit(node.data, box)) selected.add(node.data);
          if (!node.next) break;
          node = node.next;
        } while (true);
      }
      return false;
    });
  }
  return (mark: Mark) => selected.has(mark);
}

export function chartHighlights(
  data: ChartData,
  regions: ChartSelection[],
  queryOption: string | null = null,
  byOutline = false
) {
  if (queryOption === "grouped") {
    const outlines = new Set(regions.filter((area) => area.groupName).map((area) => area.drawingId));
    return { marks: new Set(data.marks), outlines };
  }
  const cluster = queryOption?.startsWith("cluster:") ? queryOption.slice("cluster:".length) : null;
  const areas = queryOption?.startsWith("area:")
    ? regions.filter((area) => `area:${area.drawingId}` === queryOption)
    : regions;
  const outlines =
    queryOption === null
      ? undefined
      : new Set(areas.filter((area) => cluster === null || area.groupName === cluster).map((area) => area.drawingId));
  if (!areas.length) return { marks: null, outlines };

  // clustered_rows assigns an overlap to its first matching named area in draw order.
  const candidates = cluster === null ? areas : areas.filter((area) => area.groupName);
  if (data.kind === "bar") {
    const index = barIndex(data);
    const marks = new Set<Mark>();
    const claimed = cluster === null ? null : new Set<Mark>();
    for (const { series, groupName } of candidates) {
      if (series?.kind !== "bar") continue;
      for (const [category, color] of series.keys) {
        const mark = index.get(color)?.get(category);
        if (!mark || claimed?.has(mark)) continue;
        claimed?.add(mark);
        if (cluster === null || groupName === cluster) marks.add(mark);
      }
    }
    return { outlines, marks };
  }
  const brushes = candidates.map((area) => {
    const { series, groupName } = area;
    // A linked preview has new bins before the saved boxes have been rebound.
    if (byOutline || series?.kind !== "scatter" || !series.boxes) return { hit: markHitTest(area), groupName };
    const hit = scatterHitTest(data, series.boxes);
    return { hit: series.excludeBoxes ? (mark: Mark) => !hit(mark) : hit, groupName };
  });
  // Capture membership in plot order during the hit test for incremental canvas updates.
  const mask = data.kind === "scatter" && queryOption === null ? new Uint8Array(data.marks.length) : undefined;
  const marks = new Set<Mark>();
  for (let i = 0; i < data.marks.length; i++) {
    const mark = data.marks[i];
    const brush = brushes.find(({ hit }) => hit(mark));
    if (!brush || (cluster !== null && brush.groupName !== cluster)) continue;
    marks.add(mark);
    if (mask) mask[i] = 1;
  }
  return { outlines, marks, mask };
}

export function drawingToPlotPoints(
  points: Point[],
  drawingToPage: (point: Point) => Point,
  pageToChart: (point: Point) => Point,
  plotOffset: Point
): Point[] {
  return points.map((point) => {
    const local = pageToChart(drawingToPage(point));
    return { x: local.x - plotOffset.x, y: local.y - plotOffset.y };
  });
}

// Parameter interval where a segment passes through the rectangle interior.
export function clipSegment(start: Point, end: Point, min: Point, max: Point): [number, number] | null {
  let enter = 0,
    leave = 1;
  for (const axis of ["x", "y"] as const) {
    const delta = end[axis] - start[axis];
    if (delta === 0) {
      if (start[axis] <= min[axis] || start[axis] >= max[axis]) return null;
    } else {
      const a = (min[axis] - start[axis]) / delta;
      const b = (max[axis] - start[axis]) / delta;
      enter = Math.max(enter, Math.min(a, b));
      leave = Math.min(leave, Math.max(a, b));
    }
  }
  return enter < leave ? [enter, leave] : null;
}

// Fractional index along the drawn path where it first enters the rectangle.
// Test whole segments: a fast stroke can cross the plot between sampled points.
export function firstPlotEntry(
  points: Point[],
  closed: boolean,
  min: Point = { x: 0, y: 0 },
  max: Point = { x: 1, y: 1 }
): number | null {
  for (let i = 1; i < points.length; i++) {
    const interval = clipSegment(points[i - 1], points[i], min, max);
    if (interval) return i - 1 + interval[0];
  }
  if (closed && points.length > 2) {
    const interval = clipSegment(points[points.length - 1], points[0], min, max);
    if (interval) return points.length - 1 + interval[0];
  }
  // A loop can surround the whole plot without crossing its interior.
  return closed && containsPoint({ x: (min.x + max.x) / 2, y: (min.y + max.y) / 2 }, points) ? points.length : null;
}

export function chartGeometry(
  width: number,
  height: number,
  x: Axis,
  y: Axis,
  padMarks = false,
  geographic = false,
  hexPitch?: number
) {
  const pitch = ((hexPitch ?? 0) * Math.PI) / 180;
  const maxElevation = Math.min(90, height * 0.25);
  const headroom = maxElevation * Math.sin(pitch);
  const plot =
    hexPitch === undefined
      ? { left: 66, top: 18, width: Math.max(1, width - 90), height: Math.max(1, height - 64) }
      : { left: 10, top: 8 + headroom, width: Math.max(1, width - 20), height: Math.max(1, height - 16 - headroom) };
  if (geographic) {
    // Equal distances in degrees occupy equal distances on this plate carrée map.
    const aspect = (x.domain[1] - x.domain[0]) / ((y.domain[1] - y.domain[0]) * Math.cos(pitch));
    const w = Math.min(plot.width, plot.height * aspect);
    const h = w / aspect;
    plot.left += (plot.width - w) / 2;
    plot.top += (plot.height - h) / 2;
    plot.width = w;
    plot.height = h;
  }
  // Give marks room inside the axes while keeping their data coordinates fixed.
  const padding = padMarks ? 8 : 0;
  const frame = {
    left: plot.left - padding,
    top: plot.top - padding,
    width: plot.width + padding * 2,
    height: plot.height + padding * 2,
  };
  const scale = (axis: Axis, range: [number, number]) =>
    (axis.type === "log" ? scaleLog() : scaleLinear()).domain(axis.domain).range(range);
  const xScale = scale(x, [plot.left, plot.left + plot.width]);
  const yScale = scale(y, [plot.top + plot.height, plot.top]);
  return {
    plot,
    frame,
    pitch,
    maxElevation,
    xScale,
    yScale,
    project: (p: Point) => ({ x: xScale(p.x), y: yScale(p.y) }),
    unproject: (p: Point) => ({ x: xScale.invert(p.x), y: yScale.invert(p.y) }),
    toAnalytical: (p: Point) => ({ x: (p.x - plot.left) / plot.width, y: 1 - (p.y - plot.top) / plot.height }),
    fromAnalytical: (p: Point) => ({ x: plot.left + p.x * plot.width, y: plot.top + (1 - p.y) * plot.height }),
    normalize: (p: Point) => ({ x: normalize(p.x, x), y: normalize(p.y, y) }),
  };
}

export function translateSelection(
  polygon: Point[],
  start: Point,
  end: Point,
  plot: { width: number; height: number },
  inverted = false
) {
  // Leave enough of the grabbed region inside the plot to pick it up again.
  function delta(from: number, to: number, size: number) {
    const inset = Math.min(0.5, 4 / size);
    return Math.max(Math.min(from, inset), Math.min(Math.max(from, 1 - inset), to)) - from;
  }
  // When dragging the exterior, keep the editable cutout within reach of the plot.
  let anchor = start;
  if (inverted) {
    const { left, right, bottom, top } = selectionBounds(polygon);
    anchor = { x: Math.max(left, Math.min(right, start.x)), y: Math.max(bottom, Math.min(top, start.y)) };
  }
  const dx = delta(anchor.x, anchor.x + (end.x - start.x), plot.width);
  const dy = delta(anchor.y, anchor.y + (end.y - start.y), plot.height);
  const transform = ({ x, y }: Point) => ({ x: x + dx, y: y + dy });
  return dx || dy ? { polygon: polygon.map(transform), transform } : null;
}

export const cornerHandles = ["nw", "ne", "se", "sw"] as const;
export const edgeHandles = ["n", "e", "s", "w"] as const;
type CornerHandle = (typeof cornerHandles)[number];
export type ResizeHandle = CornerHandle | (typeof edgeHandles)[number];
export type RotationHandle = `rotate-${CornerHandle}`;
export type SelectionHandle = ResizeHandle | RotationHandle;

export function selectionBounds(polygon: Point[]) {
  // Keep the handles reachable for outlines that extend beyond the plot.
  const xs = polygon.map((p) => p.x);
  const ys = polygon.map((p) => p.y);
  return {
    left: Math.max(0, Math.min(...xs)),
    right: Math.min(1, Math.max(...xs)),
    bottom: Math.max(0, Math.min(...ys)),
    top: Math.min(1, Math.max(...ys)),
  };
}

export function drawingLabelCenter({ polygon, holes }: Pick<ChartSelection, "polygon" | "holes">): Point {
  const { left, right, bottom, top } = selectionBounds(polygon);
  const center = { x: (left + right) / 2, y: (bottom + top) / 2 };
  if (selectsPoint(center, { polygon, holes })) return center;

  // A concave outline or a hole can leave the midpoint outside the drawing.
  // Center the label in the widest filled span at the same height.
  const crossings: number[] = [];
  for (const ring of [polygon, ...(holes ?? [])]) {
    let a = ring[ring.length - 1];
    for (const b of ring) {
      if (a.y > center.y !== b.y > center.y) crossings.push(a.x + ((center.y - a.y) * (b.x - a.x)) / (b.y - a.y));
      a = b;
    }
  }
  crossings.sort((a, b) => a - b);
  let widest = 0;
  for (let i = 1; i < crossings.length; i += 2) {
    const start = Math.max(left, crossings[i - 1]);
    const end = Math.min(right, crossings[i]);
    if (end - start > widest) {
      widest = end - start;
      center.x = (start + end) / 2;
    }
  }
  return center;
}

// Weight edge midpoints by their length so extra pen samples on one side do not shift the pivot.
// Use plot pixels throughout the turn to preserve the outline's proportions on rectangular charts.
export function rotationCenter(polygon: Point[], geometry: ReturnType<typeof chartGeometry>): Point {
  let previous = geometry.fromAnalytical(polygon[polygon.length - 1]);
  let x = 0;
  let y = 0;
  let perimeter = 0;
  for (const vertex of polygon) {
    const next = geometry.fromAnalytical(vertex);
    const length = Math.hypot(next.x - previous.x, next.y - previous.y);
    x += ((previous.x + next.x) / 2) * length;
    y += ((previous.y + next.y) / 2) * length;
    perimeter += length;
    previous = next;
  }
  const { plot } = geometry;
  return {
    x: Math.max(plot.left, Math.min(plot.left + plot.width, x / perimeter)),
    y: Math.max(plot.top, Math.min(plot.top + plot.height, y / perimeter)),
  };
}

export function rotateSelection(
  polygon: Point[],
  geometry: ReturnType<typeof chartGeometry>,
  center: Point,
  radians: number
) {
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const transform = (vertex: Point) => {
    const point = geometry.fromAnalytical(vertex);
    const dx = point.x - center.x;
    const dy = point.y - center.y;
    return geometry.toAnalytical({ x: center.x + dx * cos - dy * sin, y: center.y + dx * sin + dy * cos });
  };
  const rotated = polygon.map(transform);
  // Preserve off-plot vertices, but keep the drawing reachable for the next edit.
  return firstPlotEntry(rotated, true) === null ? null : { polygon: rotated, transform };
}

export function resizeSelection(
  polygon: Point[],
  handle: ResizeHandle,
  delta: Point,
  plot: { width: number; height: number }
) {
  const { left, right, bottom, top } = selectionBounds(polygon);
  function scale(anchor: number, edge: number, offset: number, pixels: number) {
    const span = edge - anchor;
    if (!span || !offset) return 1;
    const next = Math.min(1, Math.max(0, edge + offset));
    // Cross the fixed anchor without ever saving a zero-width or zero-height polygon.
    // At the plot boundary only the inward side is available.
    let direction = Math.sign(next - anchor);
    if (Math.abs(next - anchor) * pixels < 1e-8) {
      direction = anchor === 0 ? 1 : anchor === 1 ? -1 : -Math.sign(span);
    }
    const room = direction > 0 ? 1 - anchor : anchor;
    const minimum = Math.min(1 / pixels, Math.abs(span), room);
    return (direction * Math.max(minimum, Math.abs(next - anchor))) / span;
  }
  const anchorX = handle.includes("w") ? right : left;
  const anchorY = handle.includes("s") ? top : bottom;
  const sx = handle.includes("w")
    ? scale(anchorX, left, delta.x, plot.width)
    : handle.includes("e")
      ? scale(anchorX, right, delta.x, plot.width)
      : 1;
  const sy = handle.includes("s")
    ? scale(anchorY, bottom, delta.y, plot.height)
    : handle.includes("n")
      ? scale(anchorY, top, delta.y, plot.height)
      : 1;
  if (sx === 1 && sy === 1) return null;
  const transform = ({ x, y }: Point) => ({
    x: sx === 1 ? x : anchorX + (x - anchorX) * sx,
    y: sy === 1 ? y : anchorY + (y - anchorY) * sy,
  });
  const resized = polygon.map(transform);
  if (!hasSelectableArea(resized)) return null;
  const vertical = handle.includes("n") ? (sy < 0 ? "s" : "n") : handle.includes("s") ? (sy < 0 ? "n" : "s") : "";
  const horizontal = handle.includes("e") ? (sx < 0 ? "w" : "e") : handle.includes("w") ? (sx < 0 ? "e" : "w") : "";
  return { polygon: resized, transform, handle: (vertical + horizontal) as ResizeHandle };
}

export function transformSelection(
  selection: ChartSelection,
  edit: { polygon: Point[]; transform: (p: Point) => Point }
): ChartSelection {
  const holes = selection.holes?.map((ring) => ring.map(edit.transform));
  const band = selection.strokeBand;
  return {
    ...selection,
    // Only the outline moves synchronously. The worker binds the new
    // polygon to marks, so never reuse stale bar keys or scatter boxes.
    polygon: edit.polygon,
    holes,
    version: 1,
    series: undefined,
    ...(band && {
      strokeBand: {
        ...band,
        frame: [edit.transform(band.frame[0]), edit.transform(band.frame[1]), edit.transform(band.frame[2])],
      },
    }),
  };
}

export type BarRect = { mark: Mark; x: number; y: number; width: number; height: number };
// Rendering, hover and drawing share one layout until the plot or data changes.
const barLayouts = new WeakMap<ReturnType<typeof chartGeometry>, { data: ChartData; bars: BarRect[] }>();

export function barRectangles(data: ChartData, geometry: ReturnType<typeof chartGeometry>): BarRect[] {
  if (data.kind !== "bar") return [];
  const cached = barLayouts.get(geometry);
  if (cached?.data === data) return cached.bars;
  const bars = layoutBars(data, geometry);
  barLayouts.set(geometry, { data, bars });
  return bars;
}

function layoutBars(data: ChartData, geometry: ReturnType<typeof chartGeometry>): BarRect[] {
  const slots = data.x.domain[1] - data.x.domain[0];
  const bandwidth = (geometry.plot.width / slots) * 0.78;
  function rectangle(mark: Mark, index: number, seriesCount: number): BarRect {
    const width = bandwidth / seriesCount;
    const point = geometry.fromAnalytical(mark);
    const base = geometry.fromAnalytical({ x: mark.x, y: mark.y0 ?? 0 }).y;
    // A group can sum to zero. A one-pixel baseline keeps its contributors reachable.
    const zero = point.y === base;
    const { top, height } = geometry.plot;
    const y =
      zero && base >= top && base <= top + height
        ? Math.min(top + height - 1, Math.max(top, base - 0.5))
        : Math.min(point.y, base);
    return {
      mark,
      x: point.x - bandwidth / 2 + index * width,
      y,
      width: seriesCount === 1 ? width : width - Math.min(1, width * 0.1),
      height: zero ? 1 : Math.abs(point.y - base),
    };
  }
  if (data.stacked || data.groups.length <= 1) return data.marks.map((mark) => rectangle(mark, 0, 1));

  const bars: BarRect[] = [];
  for (const series of group(data.marks, (mark) => mark.x).values()) {
    series.sort((a, b) => String(a.colorValue).localeCompare(String(b.colorValue)));
    series.forEach((mark, index) => bars.push(rectangle(mark, index, series.length)));
  }
  return bars;
}

// Most bars are narrow. Only clip edges in the horizontal span of each bar.
function barRing(ring: Point[], geometry: ReturnType<typeof chartGeometry>, includeBoundary: boolean) {
  const { plot } = geometry;
  const path = ring.map(geometry.fromAnalytical);
  const contains = ringHitTest(path, includeBoundary, plot.top, plot.height);
  const count = Math.max(1, Math.min(64, path.length));
  const column = (x: number) => Math.max(0, Math.min(count - 1, Math.floor(((x - plot.left) / plot.width) * count)));
  const columns = Array.from({ length: count }, (): number[] => []);
  for (let i = 0; i < path.length; i++) {
    const a = path[i],
      b = path[(i + 1) % path.length];
    const first = column(Math.min(a.x, b.x)),
      last = column(Math.max(a.x, b.x));
    for (let j = first; j <= last; j++) columns[j].push(i);
  }
  function crosses(min: Point, max: Point) {
    const last = column(max.x);
    for (let j = column(min.x); j <= last; j++) {
      for (const i of columns[j]) {
        const a = path[i],
          b = path[(i + 1) % path.length];
        if (Math.max(a.y, b.y) <= min.y || Math.min(a.y, b.y) >= max.y) continue;
        if (Math.max(a.x, b.x) <= min.x || Math.min(a.x, b.x) >= max.x) continue;
        if (clipSegment(a, b, min, max)) return true;
      }
    }
    return false;
  }
  return { contains, crosses };
}

export function hitBars(
  data: ChartData,
  geometry: ReturnType<typeof chartGeometry>,
  polygon: Point[],
  inverted = false,
  holes?: Point[][]
): Mark[] {
  const outer = barRing(polygon, geometry, true);
  const cutouts = holes?.map((ring) => barRing(ring, geometry, false));
  const { plot } = geometry;
  const hits: Mark[] = [];
  for (const bar of barRectangles(data, geometry)) {
    const min = { x: Math.max(plot.left, bar.x), y: Math.max(plot.top, bar.y) };
    const max = {
      x: Math.min(plot.left + plot.width, bar.x + bar.width),
      y: Math.min(plot.top + plot.height, bar.y + bar.height),
    };
    const center = { x: (min.x + max.x) / 2, y: (min.y + max.y) / 2 };
    const hit =
      max.x > min.x &&
      max.y > min.y &&
      (outer.contains(center) || outer.crosses(min, max)) &&
      !cutouts?.some((hole) => hole.contains(center) && !hole.crosses(min, max));
    if (hit !== inverted) hits.push(bar.mark);
  }
  return hits;
}

// Drawing and moving an outline both bind it to the currently plotted axes.
export function selectionRegion(
  data: ChartData,
  geometry: ReturnType<typeof chartGeometry>,
  polygon: Point[],
  color: string | null,
  inverted = false,
  holes?: Point[][],
  capture?: { drawingId: string; zoomed?: boolean; barHits?: Mark[] }
) {
  const region = { x: data.x, y: data.y, polygon, holes, ...(inverted ? { inverted } : {}) };
  if (data.kind === "bar") {
    // Store the selected keys so SQL and both renderers use the same bars.
    const bars = capture?.barHits ?? (polygon.length ? hitBars(data, geometry, polygon, inverted, holes) : []);
    const series: SeriesSelection = {
      kind: "bar",
      color,
      stacked: data.stacked,
      aggregation: data.barAggregation,
      keys: bars.map((mark) => [mark.xValue ?? null, mark.colorValue ?? null]),
    };
    return { ...region, version: 2 as const, series };
  }
  if (data.kind === "map" || (!capture && data.kind === "scatter" && data.xKind === "number"))
    return { ...region, version: 1 as const, series: undefined };
  const series: SeriesSelection =
    data.xKind === "category"
      ? { kind: data.kind, xKind: "category", categories: data.categories.map((category) => category.key) }
      : { kind: data.kind, xKind: data.xKind };
  if (capture && series.kind === "scatter") {
    // Exclude the inside bins when inverted so offscreen rows remain selected.
    // Older drawings already stored the included boxes even when inverted.
    if (inverted && series.xKind !== "category") series.excludeBoxes = true;
    const { boxes, selected } = scatterMembership(data.marks, {
      polygon,
      holes,
      drawingId: capture.drawingId,
      inverted: inverted && !series.excludeBoxes,
    });
    series.boxes = boxes;
    // Zoomed drawings can span multiple grids. Short range filters are
    // cheap and can skip whole row groups without computing cell IDs.
    if (!capture.zoomed && boxes.length > 4) series.mask = scatterMask(data, selected);
  }
  return { ...region, version: 2 as const, series };
}

// Shared geometry prototypes. Line and thin-line select plotted observations;
// segment intersections do not imply selecting observations between endpoints.
export function linePath(points: (Point | null)[], project: (p: Point) => Point) {
  return line<Point | null>()
    .defined((p): p is Point => p !== null && Number.isFinite(p.x) && Number.isFinite(p.y))
    .x((p) => project(p!).x)
    .y((p) => project(p!).y)(points);
}

export function barBands(categories: string[], width: number) {
  return scaleBand<string>().domain(categories).range([0, width]).padding(0.15);
}

export type MapSurface = {
  project: (point: Point) => Point;
  unproject: (point: Point) => Point;
  capture: () => { image: string; attribution: string };
};

export function geographicGeometry(width: number, height: number, x: Axis, y: Axis, surface: MapSurface) {
  const geometry = chartGeometry(width, height, x, y);
  return {
    ...geometry,
    plot: { left: 0, top: 0, width, height },
    frame: { left: 0, top: 0, width, height },
    project: surface.project,
    unproject: surface.unproject,
    toAnalytical: (point: Point) => geometry.normalize(surface.unproject(point)),
    fromAnalytical: (point: Point) =>
      surface.project({
        x: x.domain[0] + point.x * (x.domain[1] - x.domain[0]),
        y: y.domain[0] + point.y * (y.domain[1] - y.domain[0]),
      }),
  };
}
