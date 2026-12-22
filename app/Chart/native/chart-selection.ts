import type { Editor, TLShapeId } from "tldraw";
import type { ChartShape } from "../chart-shape-types";
import { readSelections, serializeSelections, type ChartSelection } from "./selection.ts";
import type { ChartData } from "./chart-data";
import { selectionRegion, type chartGeometry } from "./geometry.ts";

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

// Only query consumers see a drag in progress. The chart keeps its original
// drawing as the gesture origin and writes one history entry on release.
const previews = new WeakMap<
  Editor,
  {
    drawings: Map<TLShapeId, { original: unknown; regions: ChartSelection[] }>;
    changed: (id: TLShapeId) => void;
  }
>();

export function watchChartPreviews(editor: Editor, changed: (id: TLShapeId) => void) {
  previews.set(editor, { drawings: new Map(), changed });
  return () => previews.delete(editor);
}

export function setChartPreview(
  editor: Editor,
  chart: ChartShape,
  original: unknown,
  regions: ChartSelection[] | null
) {
  const preview = previews.get(editor);
  if (!preview) return;
  if (regions) preview.drawings.set(chart.id, { original, regions });
  else if (!preview.drawings.delete(chart.id)) return;
  // A commit (or undo) already schedules the new saved value. On cancellation
  // the document is unchanged, so explicitly rerun against the original.
  if (chartAreaValue(editor, chart) === original) preview.changed(chart.id);
}

export function chartQuerySelections(editor: Editor, chart: ChartShape) {
  const saved = chartAreaValue(editor, chart);
  const preview = previews.get(editor)?.drawings.get(chart.id);
  // The document can change before React runs the gesture cleanup.
  return preview && preview.original === saved ? preview.regions : readChartSelections(saved, chart.id);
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
