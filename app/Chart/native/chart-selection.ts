import type { Editor, TLShapeId } from "tldraw";
import type { ChartShape } from "../chart-shape-types";
import { readSelections, serializeSelections, type ChartSelection } from "./selection.ts";
import type { ChartData } from "./chart-data";
import { selectionRegion, type chartGeometry } from "./geometry.ts";
import { matchingScatterMembership } from "./scatter-enclosure.ts";
import { scatterMask } from "./scatter-mask.ts";

export function chartAreaValue(editor: Editor, chart: ChartShape) {
  // Older files stored one collection on the page, including an explicit empty selection.
  const page = editor.getCurrentPage();
  if (page.meta.selectedAreaChartId === chart.id) return page.meta.nativeSelection;
  return editor.getShape<ChartShape>(chart.id)?.meta.nativeSelection;
}

export function readChartSelections(value: unknown, chartId: TLShapeId) {
  // Duplicating or pasting a chart may copy metadata containing the original chart's ID.
  return readSelections(value).filter((region) => region.chartId === chartId);
}

// A loaded overview can supply masks for older drawings. Keep them local to
// the editor so opening a document never edits it or schedules linked queries.
const querySelections = new WeakMap<Editor, Map<TLShapeId, { value: string; regions: ChartSelection[] }>>();

export function cacheSelectionMasks(
  editor: Editor,
  chartId: TLShapeId,
  value: string,
  regions: ChartSelection[],
  data: ChartData,
  revision: string
) {
  if (data.plan.mode !== "density" || data.xKind === "category") return;
  const masked = regions.map((area) => {
    const series = area.series;
    if (series?.kind !== "scatter" || series.mask || !series.boxes || series.boxes.length <= 4) return area;
    // Resized and zoomed charts can have the same axes but different bins.
    // Require exactly the saved ranges before using the current grid.
    if (
      area.sourceRevision !== revision ||
      area.x.domain.some((n, i) => n !== data.x.domain[i]) ||
      area.y.domain.some((n, i) => n !== data.y.domain[i])
    )
      return area;
    const selected = matchingScatterMembership(data, area);
    const mask = selected && scatterMask(data, selected);
    return mask ? { ...area, version: 2 as const, series: { ...series, mask } } : area;
  });
  if (masked.every((area, i) => area === regions[i])) return;
  let cache = querySelections.get(editor);
  if (!cache) {
    cache = new Map();
    querySelections.set(editor, cache);
  }
  cache.set(chartId, { value, regions: masked });
  return () => {
    if (cache.get(chartId)?.regions === masked) cache.delete(chartId);
  };
}

export function chartSelectionsForSQL(editor: Editor, chart: ChartShape) {
  const value = chartAreaValue(editor, chart);
  const cached = querySelections.get(editor)?.get(chart.id);
  return cached && cached.value === value ? cached.regions : readChartSelections(value, chart.id);
}

export function areaOnPlot(
  area: ChartSelection,
  chart: ChartShape,
  data: ChartData,
  geometry: ReturnType<typeof chartGeometry>,
  source: { id: TLShapeId; sql: string; revision: string },
  useVisualMarks = area.series?.kind === "scatter" && area.series.boxes !== undefined,
  zoomed = false
): ChartSelection {
  return {
    ...area,
    ...selectionRegion(
      data,
      geometry,
      area.polygon,
      chart.props.color,
      area.inverted,
      area.holes,
      useVisualMarks ? { drawingId: area.drawingId, zoomed } : undefined
    ),
    sourceId: source.id,
    sourceRevision: source.revision,
    sourceSQL: source.sql,
  };
}

export function setChartArea(editor: Editor, chartId: TLShapeId, regions: ChartSelection[]) {
  const page = editor.getCurrentPage();
  editor.run(() => {
    editor.updateShape<ChartShape>({
      id: chartId,
      type: "chart-shape",
      meta: { nativeSelection: serializeSelections(regions) },
    });
    if (page.meta.selectedAreaChartId === chartId) {
      editor.updatePage({ id: page.id, meta: { ...page.meta, selectedAreaChartId: null, nativeSelection: null } });
    }
  });
}
