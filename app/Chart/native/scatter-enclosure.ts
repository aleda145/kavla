import { quickselect } from "d3";
import { markHitTest, type ChartSelection, type ScatterBounds } from "./selection.ts";
import type { Mark } from "./ScatterMarks";

type Drawing = Pick<ChartSelection, "polygon" | "holes" | "inverted"> & { drawingId?: string };
type Enclosure = { key: string; boxes: ScatterBounds[] };

// A commit round-trips through JSON before the chart rebinds its drawings. Only the
// analytical outline and the plotted marks affect which data bounds it encloses.
const enclosures = new WeakMap<Mark[], Map<string, Enclosure>>();
export function scatterEnclosure(marks: Mark[], area: Drawing) {
  if (area.drawingId === undefined) return buildEnclosure(marks, area);
  let cache = enclosures.get(marks);
  if (!cache) {
    cache = new Map();
    enclosures.set(marks, cache);
  }
  const key = JSON.stringify([area.polygon, area.holes, Boolean(area.inverted)]);
  const cached = cache.get(area.drawingId);
  if (cached?.key === key) return cached.boxes;

  const boxes = buildEnclosure(marks, area);
  // Keep just the latest outline per drawing and bound retention of deleted drawings.
  cache.delete(area.drawingId);
  if (cache.size >= 32) cache.delete(cache.keys().next().value!);
  cache.set(area.drawingId, { key, boxes });
  return boxes;
}

// Points have zero-width bounds. Density marks carry the actual data extrema of their bin.
// Splitting between distinct columns or rows keeps the child boxes disjoint in data space.
function buildEnclosure(marks: Mark[], area: Drawing) {
  const hit = markHitTest(area);
  const indices = new Uint32Array(marks.length);
  const selected = new Uint8Array(marks.length);
  const coordinates = new Float64Array(marks.length);
  for (let i = 0; i < marks.length; i++) {
    if (!marks[i].bounds) throw new Error("Missing scatter mark bounds.");
    indices[i] = i;
    selected[i] = Number(hit(marks[i]));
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
  return result;
}
