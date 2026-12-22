import type { ChartData } from "./chart-data.ts";
import { commitDrawing, zoomedPlot, type ChartZoom } from "./chart-zoom.ts";
import { chartGeometry, chartHighlights, hitBars, selectionRegion } from "./geometry.ts";
import { scatterMembership } from "./scatter-enclosure.ts";
import { markHitTest, type ChartSelection, type ScatterBounds } from "./selection.ts";

export type DragStart = {
  plotId: number;
  view: ChartZoom;
  detail?: { plotId: number; view: ChartZoom };
  width: number;
  height: number;
  color: string | null;
  fixed: ChartSelection[];
  debug: boolean;
};
type Outline = Pick<ChartSelection, "polygon" | "holes" | "inverted" | "drawingId">;
export type DragMove = { outline: Outline } | { preview: ChartSelection } | { release: ChartSelection };
export type DragFrame = { mask: Uint8Array; rows: number; boxes?: ScatterBounds[]; preview?: ChartSelection };
export type DragCommit = { committed: ChartSelection; selected?: Uint8Array; frame?: DragFrame };
export type DragRequest = {
  kind: "drag";
  chartId: string;
  // The first request returns its ID. Paint-only moves send just the outline.
  start: DragStart | number;
  move: DragMove;
};

export function createPlotDrag(start: DragStart, full: ChartData, refined?: ChartData) {
  const { view, width, height, color, debug } = start;
  const detail = refined && start.detail ? { view: start.detail.view, data: refined } : null;
  const plot = zoomedPlot(full, view, detail);
  const padMarks = plot.kind === "line" || (plot.kind === "scatter" && plot.plan.mode === "points");
  const geometry = chartGeometry(width, height, plot.x, plot.y, padMarks);
  const fixed = chartHighlights(plot, start.fixed).marks;
  const { marks } = plot;
  let last: { key: string; selected: Uint8Array; barHits?: ChartData["marks"] } | undefined;

  function membership(area: Outline) {
    const { polygon, holes, inverted } = area;
    const key = JSON.stringify([polygon, holes, Boolean(inverted)]);
    if (last?.key === key) return last;
    const selected = new Uint8Array(marks.length);
    // Keep layout order for the saved keys. Grouped bars can differ from plot order.
    const barHits = plot.kind === "bar" ? hitBars(plot, geometry, polygon, inverted, holes) : undefined;
    if (barHits) {
      const bars = new Set(barHits);
      for (let i = 0; i < marks.length; i++) selected[i] = Number(bars.has(marks[i]));
    } else {
      const hit = markHitTest(area);
      for (let i = 0; i < marks.length; i++) selected[i] = Number(hit(marks[i]));
    }
    last = { key, selected, barHits };
    return last;
  }

  return (move: DragMove): DragFrame | DragCommit => {
    const area = "outline" in move ? move.outline : "preview" in move ? move.preview : move.release;
    const { polygon, holes, inverted, drawingId } = area;
    // The moving scatter's mask must match its saved boxes. Numeric
    // inversions save the interior as exclusions, even outside the viewport.
    const exclude = plot.kind === "scatter" && inverted && plot.xKind !== "category";
    const inside = exclude ? { ...area, inverted: false } : area;
    const { selected, barHits } = membership(inside);
    // Transfer a separate union. Keep the moving hits intact for release.
    const mask = new Uint8Array(marks.length);
    let rows = 0;
    for (let i = 0; i < marks.length; i++) {
      const mark = marks[i];
      const moving = exclude ? !selected[i] && mark.x >= 0 && mark.x <= 1 && mark.y >= 0 && mark.y <= 1 : selected[i];
      if (moving || fixed?.has(mark)) {
        mask[i] = 1;
        rows += mark.count;
      }
    }
    const frame: DragFrame = { mask, rows };
    if (debug && plot.kind === "scatter" && !("release" in move))
      frame.boxes = scatterMembership(marks, area, exclude ? undefined : selected).boxes;
    if ("outline" in move) return frame;

    // Prime the enclosure used by selectionRegion and the next linked plot.
    if (plot.kind === "scatter") scatterMembership(marks, inside, selected);
    const bound = {
      ...("preview" in move ? move.preview : move.release),
      ...selectionRegion(plot, geometry, polygon, color, inverted, holes, { drawingId, zoomed: view.k > 1, barHits }),
    };
    const pending = view.k > 1 && full.reduced && detail?.view !== view;
    const committed = commitDrawing(bound, view, full, plot, detail, pending);
    if ("preview" in move) return { ...frame, preview: committed };
    // Zoomed commits can combine grids. Only seed an identical overview.
    if (view.k !== 1) return { committed };
    return { committed, frame, selected: plot.kind === "scatter" ? selected.slice() : undefined };
  };
}
