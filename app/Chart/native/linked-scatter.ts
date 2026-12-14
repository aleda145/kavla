import type { ChartRowsRelation } from "../../SQLTextArea/selected-area";
import type { Mark } from "./ScatterMarks";
import { scatterGrid, type ChartData } from "./chart-data.ts";
import { rebinScatterCells } from "./chart-zoom.ts";
import { pointBudget } from "./planner.ts";
import { colorLimit } from "./plot-query.ts";
import { linkedCoordinates, type ScatterCoordinates } from "./scatter-coordinates.ts";
import { matchingScatterMembership } from "./scatter-enclosure.ts";
import { markHitTest, normalize, type Axis, type ChartSelection } from "./selection.ts";

export type ScatterSnapshot = {
  data: ChartData;
  revision: string;
  color: string | null;
  coordinateCache: ScatterCoordinates;
};

const bin = (fraction: number, size: number) => Math.min(size - 1, Math.max(0, Math.floor(fraction * size)));

// The SQL relation selects whole cells. A changed grid, a zoomed drawing or
// a legacy polygon may split them, in which case we need the original rows.
function cellFilter(data: ChartData, area: ChartSelection) {
  const s = area.series;
  if (
    s?.kind !== "scatter" ||
    !s.boxes ||
    s.xKind !== data.xKind ||
    area.x.field !== data.x.field ||
    area.y.field !== data.y.field ||
    area.x.type !== data.x.type ||
    area.y.type !== data.y.type ||
    area.x.domain.some((v, i) => v !== data.x.domain[i]) ||
    area.y.domain.some((v, i) => v !== data.y.domain[i])
  )
    return;
  const { columns, rows } = data.plan;
  const { mask, excludeBoxes } = s;
  // Native grid centers are aligned by construction. An exact linked plot
  // can have a different origin, but each cell fits in one destination bin.
  const indexOf = (cell: Mark) => {
    if (!data.zoomGrid?.reprojected) return bin(cell.x, columns) + columns * bin(cell.y, rows);
    return bin(normalize(cell.bounds![0], data.x), columns) + columns * bin(normalize(cell.bounds![2], data.y), rows);
  };
  if (mask) {
    if (data.approximate || mask.columns !== columns || mask.rows !== rows) return;
    const bytes = new Uint8Array(mask.bits.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(mask.bits.slice(i * 2, i * 2 + 2), 16);
    return (cell: Mark) => {
      const index = indexOf(cell);
      return Boolean(bytes[index >> 3] & (128 >> (index & 7))) !== Boolean(excludeBoxes);
    };
  }
  const membership = matchingScatterMembership(data, area);
  if (!membership) return;
  // Approximate overviews save membership on the original fine cells.
  if (data.approximate || !data.zoomGrid || data.zoomGrid.marks === data.marks)
    return (_: Mark, i: number) => Boolean(membership[i]) !== Boolean(excludeBoxes);
  const hits = new Uint8Array(columns * rows);
  data.marks.forEach((mark, i) => {
    hits[bin(mark.x, columns) + columns * bin(mark.y, rows)] = membership[i];
  });
  return (cell: Mark) => Boolean(hits[indexOf(cell)]) !== Boolean(excludeBoxes);
}

// Keep the original cells behind every linked plot. Repeated links never
// approximate an already estimated count or materialize individual rows.
export function linkedScatter(
  data: ChartData,
  relation: ChartRowsRelation,
  regions: ChartSelection[],
  color: string | null,
  width: number,
  height: number,
  approx: boolean,
  coordinateCache: ScatterCoordinates
): ChartData | undefined {
  if (data.plan.mode !== "density" || data.kind !== "scatter" || data.xKind === "category") return;
  const labelColor = relation.kind !== "selection" && color === "cluster";
  const brushes: { hit: (cell: Mark, i: number) => boolean; label?: string }[] = [];
  for (const area of regions) {
    if (relation.kind === "selection") {
      if (relation.drawingId && area.drawingId !== relation.drawingId) continue;
    } else if (!area.groupName) continue;
    const hit = cellFilter(data, area);
    if (!hit) return;
    brushes.push({ hit, label: area.groupName });
  }

  // Undefined skips the cell. SQL NULL is a retained, unlabeled cluster.
  function classify(cell: Mark, i: number) {
    const match = brushes.find((brush) => brush.hit(cell, i));
    if (relation.kind === "selection" && !match) return;
    if (relation.kind === "cluster" && match?.label !== relation.label) return;
    return match?.label ?? null;
  }
  const excluded = relation.kind === "clustered" ? data.excluded : 0;
  const grid = scatterGrid(width, height);
  const exact = linkedCoordinates(coordinateCache, data, grid, classify, color !== null, labelColor, excluded);
  if (exact) return exact;

  const cells = data.zoomGrid?.marks ?? data.marks;
  const fine: Mark[] = [];
  const groups = new Set<string | null>();
  let valid = 0;
  let xmin = Infinity,
    xmax = -Infinity,
    ymin = Infinity,
    ymax = -Infinity;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    // The first named drawing wins even if a later one overlaps it.
    const label = classify(cell, i);
    if (label === undefined) continue;
    const [left, right, bottom, top] = cell.bounds!;
    xmin = Math.min(xmin, left);
    xmax = Math.max(xmax, right);
    ymin = Math.min(ymin, bottom);
    ymax = Math.max(ymax, top);
    valid += cell.count;
    const mark: Mark = { x: cell.x, y: cell.y, bounds: cell.bounds, count: cell.count };
    if (color) {
      mark.groups = labelColor ? [{ key: label, count: cell.count }] : cell.groups;
      if (!mark.groups) return;
      for (const group of mark.groups) {
        if (group.key === undefined) return; // Cannot recompute a filtered top-eight palette from Other.
        groups.add(group.key);
      }
      if (groups.size > colorLimit) return;
    }
    fine.push(mark);
  }
  if (valid <= pointBudget || xmin === xmax || ymin === ymax) return;
  const x: Axis = { ...data.x, domain: [xmin, xmax] };
  const y: Axis = { ...data.y, domain: [ymin, ymax] };
  let { columns, rows } = grid;
  const xStart = normalize(xmin, data.x);
  const yStart = normalize(ymin, data.y);
  const dx = normalize(xmax, data.x) - xStart;
  const dy = normalize(ymax, data.y) - yStart;
  if (!(dx > 0 && dy > 0)) return;
  const availableX = dx * data.plan.columns * (data.zoomGrid?.scale ?? 1);
  const availableY = dy * data.plan.rows * (data.zoomGrid?.scale ?? 1);
  let approximate = false;
  for (const cell of fine) {
    const [left, right, bottom, top] = cell.bounds!;
    const l = normalize(left, x),
      r = normalize(right, x);
    const b = normalize(bottom, y),
      t = normalize(top, y);
    if (bin(l, columns) !== bin(r, columns) || bin(b, rows) !== bin(t, rows)) {
      // As with zoom, request fresh detail when the grid would leave large gaps.
      if (!approx || availableX < columns / 2 || availableY < rows / 2) return;
      approximate = true;
    }
    // Keep ties between source columns and rows for the enclosure algorithm.
    // Observed midpoints are for display only, never for splitting source cells.
    cell.x = Math.min(1, Math.max(0, (cell.x - xStart) / dx));
    cell.y = Math.min(1, Math.max(0, (cell.y - yStart) / dy));
  }
  if (approximate) {
    // When the selection is a small fraction of the parent, wider bins avoid
    // artificial empty stripes between source columns or rows.
    columns = Math.min(columns, Math.max(1, Math.round(availableX)));
    rows = Math.min(rows, Math.max(1, Math.round(availableY)));
  }
  const scale = Math.min(availableX / columns, availableY / rows);
  const plot: ChartData = {
    ...data,
    x,
    y,
    valid,
    excluded,
    total: valid + excluded,
    inView: valid,
    groups: [...groups].sort((a, b) => String(a).localeCompare(String(b))),
    zoomGrid: approx ? { marks: fine, scale, reprojected: true } : undefined,
    approximate,
    plan: { mode: "density", columns, rows, sql: "" },
  };
  const merged = rebinScatterCells(plot, fine, x, y, columns, rows, false);
  if (merged.inView !== valid) return;
  plot.marks = merged.marks;
  return plot;
}

// Rebinding a saved outline must select the same rows as a fresh DuckDB
// plot. Check every possible destination bin of a straddling cell.
export function canRebindScatter(plot: ChartData, regions: ChartSelection[], width: number, height: number) {
  if (!plot.approximate || !regions.length) return true;
  const { columns, rows } = plot.plan;
  const target = scatterGrid(width, height);
  if (target.columns !== columns || target.rows !== rows) return false;
  for (const area of regions) {
    if (area.series?.kind !== "scatter" || !area.series.boxes) continue;
    const hit = markHitTest(area);
    for (const cell of plot.zoomGrid!.marks) {
      const [left, right, bottom, top] = cell.bounds!;
      const x0 = bin(normalize(left, plot.x), columns),
        x1 = bin(normalize(right, plot.x), columns);
      const y0 = bin(normalize(bottom, plot.y), rows),
        y1 = bin(normalize(top, plot.y), rows);
      if (x0 === x1 && y0 === y1) continue;
      const selected = hit({ x: (x0 + 0.5) / columns, y: (y0 + 0.5) / rows });
      for (let i = x0; i <= x1; i++) {
        for (let j = y0; j <= y1; j++) {
          if (selected !== hit({ x: (i + 0.5) / columns, y: (j + 0.5) / rows })) return false;
        }
      }
    }
  }
  return true;
}
