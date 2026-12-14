import { quickselect } from "d3";
import { boundaryEpsilon, markHitTest, normalize, type ChartSelection, type ScatterBounds } from "./selection.ts";
import type { ChartData } from "./chart-data.ts";
import type { Mark } from "./ScatterMarks";

type Drawing = Pick<ChartSelection, "polygon" | "holes" | "inverted"> & { drawingId?: string };
type Enclosure = { boxes: ScatterBounds[]; selected: Uint8Array };

// Count from the original grid, never from reprojected or estimated marks.
// If no edge touches a cell's observed bounds, one point determines the
// membership of every row in it. Corners alone can miss a hole or a thin brush.
export function scatterCountPlan(data: ChartData, regions: ChartSelection[]) {
  if (data.kind !== "scatter" || data.plan.mode !== "density" || data.xKind === "category") return null;
  const brushes = [];
  for (const region of regions) {
    if (
      region.x.domain.some((n, i) => n !== data.x.domain[i]) ||
      region.y.domain.some((n, i) => n !== data.y.domain[i])
    )
      return null;
    const scatter = region.series?.kind === "scatter" ? region.series : undefined;
    const boxes = scatter?.boxes;
    if (boxes && boxes.length > 8) return null;
    const edges = [region.polygon, ...(region.holes ?? [])].flatMap((ring) =>
      ring.map((a, i) => {
        const b = ring[(i + 1) % ring.length];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        return {
          a,
          dx,
          dy,
          tolerance: boundaryEpsilon * Math.hypot(dx, dy),
          left: Math.min(a.x, b.x) - boundaryEpsilon,
          right: Math.max(a.x, b.x) + boundaryEpsilon,
          bottom: Math.min(a.y, b.y) - boundaryEpsilon,
          top: Math.max(a.y, b.y) + boundaryEpsilon,
        };
      })
    );
    brushes.push({ boxes, exclude: scatter?.excludeBoxes, edges, hit: markHitTest(region) });
  }
  let rows = 0;
  const boundary: ScatterBounds[] = [];
  for (const mark of data.zoomGrid?.marks ?? data.marks) {
    const bounds = mark.bounds!;
    const [xmin, xmax, ymin, ymax] = bounds;
    const left = normalize(xmin, data.x);
    const right = normalize(xmax, data.x);
    const bottom = normalize(ymin, data.y);
    const top = normalize(ymax, data.y);
    const center = { x: (left + right) / 2, y: (bottom + top) / 2 };
    let partial = false;
    const inside = brushes.some(({ boxes, exclude, edges, hit }) => {
      if (boxes) {
        for (const [x0, x1, y0, y1] of boxes) {
          if (xmin > x1 || xmax < x0 || ymin > y1 || ymax < y0) continue;
          if (xmin >= x0 && xmax <= x1 && ymin >= y0 && ymax <= y1) return !exclude;
          partial = true;
          return false;
        }
        return Boolean(exclude);
      }
      for (const e of edges) {
        if (left > e.right || right < e.left || bottom > e.top || top < e.bottom) continue;
        // A diagonal's bounding box can span the whole chart. Project the
        // cell onto the edge normal to reject cells entirely on one side.
        const distance = (center.x - e.a.x) * e.dy - (center.y - e.a.y) * e.dx;
        const radius = (Math.abs(e.dy) * (right - left) + Math.abs(e.dx) * (top - bottom)) / 2;
        if (Math.abs(distance) <= radius + e.tolerance) {
          partial = true;
          return false;
        }
      }
      return hit(center);
    });
    if (inside) rows += mark.count;
    else if (partial) {
      boundary.push(bounds);
      // For fragmented boundaries use the saved selection directly.
      if (boundary.length > 8) return null;
    }
  }
  return { rows, boundary };
}

export function matchesScatterBins(data: ChartData, area: ChartSelection) {
  return matchingScatterMembership(data, area) !== undefined;
}

export function matchingScatterMembership(data: ChartData, area: ChartSelection) {
  if (area.series?.kind !== "scatter" || !area.series.boxes) return;
  const saved = area.series.boxes;
  const { boxes, selected } = scatterMembership(
    data.marks,
    area.series.excludeBoxes ? { ...area, inverted: false } : area,
    data.approximate ? data.zoomGrid?.marks : undefined
  );
  if (boxes.length === saved.length && boxes.every((box, i) => box.every((n, j) => n === saved[i][j]))) return selected;
}

// A commit round-trips through JSON before the chart rebinds its drawings. Only the
// analytical outline and the plotted marks affect which data bounds it encloses.
const enclosures = new WeakMap<Mark[], Map<string, Enclosure & { key: string }>>();
export function scatterEnclosure(marks: Mark[], area: Drawing, sourceCells?: Mark[], offscreen?: Drawing) {
  return scatterMembership(marks, area, sourceCells, offscreen).boxes;
}

export function scatterMembership(marks: Mark[], area: Drawing, sourceCells?: Mark[], offscreen?: Drawing): Enclosure {
  if (area.drawingId === undefined || offscreen) return buildEnclosure(marks, area, sourceCells, offscreen);
  let cache = enclosures.get(marks);
  if (!cache) {
    cache = new Map();
    enclosures.set(marks, cache);
  }
  const key = JSON.stringify([area.polygon, area.holes, Boolean(area.inverted)]);
  const cached = cache.get(area.drawingId);
  if (cached?.key === key) return cached;

  const result = buildEnclosure(marks, area, sourceCells);
  // Keep just the latest outline per drawing and bound retention of deleted drawings.
  cache.delete(area.drawingId);
  if (cache.size >= 32) cache.delete(cache.keys().next().value!);
  cache.set(area.drawingId, { key, ...result });
  return result;
}

// Points have zero-width bounds. Density marks carry the actual data extrema of their bin.
// Splitting between distinct columns or rows keeps the child boxes disjoint in data space.
function buildEnclosure(displayed: Mark[], area: Drawing, sourceCells?: Mark[], offscreen?: Drawing) {
  const hit = markHitTest(area);
  const hiddenHit = offscreen && markHitTest(offscreen);
  // A reprojected bin's bounding rectangle may include a neighboring bin's
  // rows. Compact the underlying cells against the entire original grid.
  const marks = sourceCells ?? displayed;
  const members = sourceCells ? new Map<Mark, boolean>() : null;
  if (members) {
    for (const mark of displayed) {
      const selected = hit(mark);
      if (selected || hiddenHit) for (const cell of mark.cells!) members.set(cell, selected);
    }
  }
  const indices = new Uint32Array(marks.length);
  const selected = new Uint8Array(marks.length);
  const coordinates = new Float64Array(marks.length);
  for (let i = 0; i < marks.length; i++) {
    if (!marks[i].bounds) throw new Error("Missing scatter mark bounds.");
    indices[i] = i;
    selected[i] = Number(members ? (members.get(marks[i]) ?? hiddenHit?.(marks[i]) ?? false) : hit(marks[i]));
  }

  const result: ScatterBounds[] = [];
  function enclose(start: number, end: number) {
    const box: ScatterBounds = [Infinity, -Infinity, Infinity, -Infinity];
    let count = 0;
    for (let i = start; i < end; i++) {
      const index = indices[i];
      if (!selected[index]) continue;
      count++;
      const bounds = marks[index].bounds!;
      box[0] = Math.min(box[0], bounds[0]);
      box[1] = Math.max(box[1], bounds[1]);
      box[2] = Math.min(box[2], bounds[2]);
      box[3] = Math.max(box[3], bounds[3]);
    }
    if (!count) return;
    if (count === end - start) {
      result.push(box);
      return;
    }

    // Compact the overlapping marks into the same range. Sibling ranges never overlap.
    let inside = start;
    let xmin = Infinity,
      xmax = -Infinity,
      ymin = Infinity,
      ymax = -Infinity;
    for (let i = start; i < end; i++) {
      const index = indices[i];
      const mark = marks[index];
      const b = mark.bounds!;
      if (b[0] > box[1] || b[1] < box[0] || b[2] > box[3] || b[3] < box[2]) continue;
      indices[inside++] = index;
      xmin = Math.min(xmin, mark.x);
      xmax = Math.max(xmax, mark.x);
      ymin = Math.min(ymin, mark.y);
      ymax = Math.max(ymax, mark.y);
    }
    if (inside - start === count) {
      result.push(box);
      return;
    }

    // Find the last coordinate of the lower half without sorting either half.
    // Keep ties on the left unless the whole last row or column must go right.
    const splitX = xmax - xmin >= ymax - ymin;
    const max = splitX ? xmax : ymax;
    for (let i = start; i < inside; i++) {
      const mark = marks[indices[i]];
      coordinates[i] = splitX ? mark.x : mark.y;
    }
    const mid = start + Math.floor((inside - start) / 2) - 1;
    quickselect(coordinates, mid, start, inside - 1);
    const pivot = coordinates[mid];
    let split = start;
    for (let i = start; i < inside; i++) {
      const index = indices[i];
      const value = splitX ? marks[index].x : marks[index].y;
      if (value > pivot || (value === pivot && pivot === max)) continue;
      indices[i] = indices[split];
      indices[split++] = index;
    }
    if (split === start || split === inside)
      throw new Error("Indistinguishable scatter marks have different selections.");
    enclose(start, split);
    enclose(split, inside);
  }
  enclose(0, indices.length);
  return { boxes: result, selected };
}
