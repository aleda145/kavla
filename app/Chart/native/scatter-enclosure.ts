import { markHitTest, type ChartSelection, type ScatterBounds } from "./selection.ts";
import type { Mark } from "./ScatterMarks";

type Entry = { mark: Mark; bounds: ScatterBounds; selected: boolean };

// Points have zero-width bounds. Density marks carry the actual data extrema of their bin.
// Splitting between distinct columns or rows keeps the child boxes disjoint in data space.
export function scatterEnclosure(marks: Mark[], area: Pick<ChartSelection, "polygon" | "holes" | "inverted">) {
  const hit = markHitTest(area);
  const entries = marks.map((mark) => {
    if (!mark.bounds) throw new Error("Missing scatter mark bounds.");
    return { mark, bounds: mark.bounds, selected: hit(mark) };
  });
  const result: ScatterBounds[] = [];
  function enclose(entries: Entry[]) {
    const box: ScatterBounds = [Infinity, -Infinity, Infinity, -Infinity];
    for (const { bounds, selected } of entries) {
      if (!selected) continue;
      box[0] = Math.min(box[0], bounds[0]);
      box[1] = Math.max(box[1], bounds[1]);
      box[2] = Math.min(box[2], bounds[2]);
      box[3] = Math.max(box[3], bounds[3]);
    }
    if (box[0] > box[1]) return;
    const inside = entries.filter(
      ({ bounds: b }) => b[0] <= box[1] && b[1] >= box[0] && b[2] <= box[3] && b[3] >= box[2]
    );
    if (inside.every((entry) => entry.selected)) {
      result.push(box);
      return;
    }
    let xmin = Infinity,
      xmax = -Infinity,
      ymin = Infinity,
      ymax = -Infinity;
    for (const { mark } of inside) {
      xmin = Math.min(xmin, mark.x);
      xmax = Math.max(xmax, mark.x);
      ymin = Math.min(ymin, mark.y);
      ymax = Math.max(ymax, mark.y);
    }
    const axis = xmax - xmin >= ymax - ymin ? "x" : "y";
    inside.sort((a, b) => a.mark[axis] - b.mark[axis]);
    const mid = Math.floor(inside.length / 2);
    let split = mid;
    while (split < inside.length && inside[split - 1].mark[axis] === inside[split].mark[axis]) split++;
    if (split === inside.length) {
      split = mid;
      while (split > 0 && inside[split - 1].mark[axis] === inside[split].mark[axis]) split--;
    }
    if (!split) throw new Error("Indistinguishable scatter marks have different selections.");
    enclose(inside.slice(0, split));
    enclose(inside.slice(split));
  }
  enclose(entries);
  return result;
}
