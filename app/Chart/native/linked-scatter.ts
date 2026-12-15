import type { ChartRowsRelation } from "../../SQLTextArea/selected-area";
import type { Mark } from "./ScatterMarks";
import { scatterGrid, type ChartData } from "./chart-data.ts";
import { pointBudget } from "./planner.ts";
import { colorLimit } from "./plot-query.ts";
import { linkedCoordinates, type ScatterCoordinates } from "./scatter-coordinates.ts";
import { matchingScatterMembership } from "./scatter-enclosure.ts";
import { normalize, type Axis, type ChartSelection } from "./selection.ts";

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
  if (mask) {
    if (data.plan.mode !== "density" || mask.columns !== columns || mask.rows !== rows) return;
    const bytes = new Uint8Array(mask.bits.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(mask.bits.slice(i * 2, i * 2 + 2), 16);
    return (cell: Mark) => {
      const index = bin(cell.x, columns) + columns * bin(cell.y, rows);
      return Boolean(bytes[index >> 3] & (128 >> (index & 7))) !== Boolean(excludeBoxes);
    };
  }
  const membership = matchingScatterMembership(data, area);
  if (!membership) return;
  return (_: Mark, i: number) => Boolean(membership[i]) !== Boolean(excludeBoxes);
}

function scatterClassifier(data: ChartData, relation: ChartRowsRelation, regions: ChartSelection[]) {
  if (data.kind !== "scatter" || data.xKind === "category" || data.approximate) return;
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
  return function classify(cell: Mark, i: number) {
    const match = brushes.find((brush) => brush.hit(cell, i));
    if (relation.kind === "selection" && !match) return;
    if (relation.kind === "cluster" && match?.label !== relation.label) return;
    return match?.label ?? null;
  };
}

// Membership can be exact even when the destination grid would split a cell.
export function linkedRowCount(data: ChartData, relation: ChartRowsRelation, regions: ChartSelection[]) {
  if (data.kind !== "scatter" || data.approximate || data.inView !== data.valid) return;
  // Adding a cluster column retains even rows with invalid coordinates.
  if (relation.kind === "clustered") return data.total;
  const classify = scatterClassifier(data, relation, regions);
  if (!classify) return;
  let count = 0;
  for (let i = 0; i < data.marks.length; i++) {
    const mark = data.marks[i];
    if (classify(mark, i) !== undefined) count += mark.count;
  }
  return count;
}

// Only confirmed overviews can supply another plot. A straddling cell
// gives us a preview while DuckDB computes the actual destination bins.
export function linkedScatter(
  data: ChartData,
  relation: ChartRowsRelation,
  regions: ChartSelection[],
  color: string | null,
  width: number,
  height: number,
  coordinateCache: ScatterCoordinates,
  line = false
): ChartData | undefined {
  const classify = scatterClassifier(data, relation, regions);
  if (!classify) return;
  const labelColor = relation.kind !== "selection" && color === "cluster";
  const excluded = relation.kind === "clustered" ? data.excluded : 0;
  const grid = scatterGrid(width, height);
  const exact = linkedCoordinates(
    coordinateCache,
    data,
    grid,
    classify,
    color !== null,
    labelColor,
    excluded,
    line ? width : undefined
  );
  if (exact || line || data.plan.mode === "points") return exact;

  const cells = data.marks;
  const selected: Mark[] = [];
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
    selected.push(mark);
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
  const availableX = dx * data.plan.columns;
  const availableY = dy * data.plan.rows;
  let approximate = false;
  for (const cell of selected) {
    const [left, right, bottom, top] = cell.bounds!;
    const l = normalize(left, x),
      r = normalize(right, x);
    const b = normalize(bottom, y),
      t = normalize(top, y);
    if (bin(l, columns) !== bin(r, columns) || bin(b, rows) !== bin(t, rows)) {
      // As with zoom, request fresh detail when the grid would leave large gaps.
      if (availableX < columns / 2 || availableY < rows / 2) return;
      approximate = true;
    }
  }
  if (approximate) {
    // When the selection is a small fraction of the parent, wider bins avoid
    // artificial empty stripes between source columns or rows.
    columns = Math.min(columns, Math.max(1, Math.round(availableX)));
    rows = Math.min(rows, Math.max(1, Math.round(availableY)));
  }
  const plot: ChartData = {
    ...data,
    x,
    y,
    valid,
    excluded,
    total: valid + excluded,
    inView: valid,
    groups: [...groups].sort((a, b) => String(a).localeCompare(String(b))),
    approximate,
    plan: { mode: "density", columns, rows, sql: "" },
  };
  plot.marks = mergeBins(plot, selected);
  return plot;
}

// The destination domain covers all selected cells. The midpoint gives
// the exact bin when both extrema land together, and an estimate otherwise.
function mergeBins(data: ChartData, selected: Mark[]) {
  const {
    x,
    y,
    plan: { columns, rows },
  } = data;
  const cells = new Map<number, Mark>();
  for (const mark of selected) {
    const [left, right, bottom, top] = mark.bounds!;
    const col = bin((normalize(left, x) + normalize(right, x)) / 2, columns);
    const row = bin((normalize(bottom, y) + normalize(top, y)) / 2, rows);
    const index = row * columns + col;
    let cell = cells.get(index);
    if (!cell) {
      cell = { x: (col + 0.5) / columns, y: (row + 0.5) / rows, count: 0, bounds: [left, right, bottom, top] };
      cells.set(index, cell);
    }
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
  return marks;
}
