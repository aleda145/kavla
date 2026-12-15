import { coordinatePoint } from "./scatter-coordinates.ts";
import type { ChartData } from "./chart-data.ts";
import type { Mark } from "./ScatterMarks";

// Transfer one numeric buffer, keeping the worker's cached marks intact.
// Only coordinates with reproducible labels use this point representation.
// Source strings, dates, categorical points, bars and lines use structured clone.
export function packMarks(data: ChartData) {
  const { marks, groups } = data;
  if (data.numericPoints) {
    const values = new Float64Array(marks.length * 5);
    let i = 0;
    for (const mark of marks) {
      values[i++] = mark.x;
      values[i++] = mark.y;
      values[i++] = mark.bounds![0];
      values[i++] = mark.bounds![2];
      values[i++] = groups.indexOf(mark.group);
    }
    return values;
  }
  if (data.plan.mode !== "density") return;
  // Each record contains x, y, count, four extrema and (palette index, count)
  // pairs in display order. Unused pairs have a zero count.
  const stride = 7 + 2 * groups.length;
  const bins = new Float64Array(marks.length * stride);
  let i = 0;
  for (const mark of marks) {
    bins[i] = mark.x;
    bins[i + 1] = mark.y;
    bins[i + 2] = mark.count;
    bins.set(mark.bounds!, i + 3);
    if (mark.groups) {
      let j = i + 7;
      for (const group of mark.groups) {
        bins[j++] = groups.indexOf(group.key);
        bins[j++] = group.count;
      }
    }
    i += stride;
  }
  return bins;
}

export function unpackMarks(bins: Float64Array, { numericPoints, groups }: ChartData) {
  const marks: Mark[] = [];
  if (numericPoints) {
    for (let i = 0; i < bins.length; i += 5) {
      const group = groups[bins[i + 4]] ?? null;
      marks.push(coordinatePoint(bins[i], bins[i + 1], bins[i + 2], bins[i + 3], group));
    }
    return marks;
  }
  const stride = 7 + 2 * groups.length;
  for (let i = 0; i < bins.length; i += stride) {
    const mark: Mark = {
      x: bins[i],
      y: bins[i + 1],
      count: bins[i + 2],
      bounds: [bins[i + 3], bins[i + 4], bins[i + 5], bins[i + 6]],
    };
    if (groups.length) {
      mark.groups = [];
      for (let j = i + 7; j < i + stride && bins[j + 1]; j += 2)
        mark.groups.push({ key: groups[bins[j]], count: bins[j + 1] });
    }
    marks.push(mark);
  }
  return marks;
}
