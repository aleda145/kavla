import { atom, useComputed, useValue, type Editor, type TLShapeId } from "tldraw";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import { getSelectedAreaSource, type ChartRowsRelation } from "./selected-area";

// The SQL view owns the tooltip. The source chart renders into it so the
// preview shares its plot, zoom and colors without a second chart session.
const chartHover = atom<{
  editor: Editor;
  chartId: TLShapeId;
  relation: ChartRowsRelation;
  container: HTMLElement;
  onGoTo: () => void;
} | null>("SQL chart hover", null);

export function chartReferenceSize() {
  return { width: Math.min(328, window.innerWidth - 16), height: 250 };
}

export function showChartReference(
  editor: Editor,
  queryId: TLShapeId,
  name: string,
  container: HTMLElement,
  dismiss: () => void
) {
  const query = editor.getShape<SQLTextAreaShape>(queryId);
  const area = query && getSelectedAreaSource(editor, query.props.text, query);
  const relation = area?.bindings.find((row) => row.name.toLowerCase() === name);
  if (!area?.chart || !relation) {
    container.textContent = "Source chart unavailable";
    return () => {
      container.textContent = "";
    };
  }
  // Both SQL views measure the host before the chart portal has mounted.
  const { width, height } = chartReferenceSize();
  container.style.width = `${width}px`;
  container.style.minHeight = `${height}px`;
  const chartId = area.chart.id;
  const hover = {
    editor,
    chartId,
    relation,
    container,
    onGoTo() {
      dismiss();
      navigateToChart(editor, chartId);
    },
  };
  chartHover.set(hover);
  return () => {
    if (chartHover.get() === hover) chartHover.set(null);
    container.style.width = "";
    container.style.minHeight = "";
  };
}

export function useChartReference(editor: Editor, chartId: TLShapeId) {
  return useValue(
    "SQL reference to this chart",
    () => {
      const hover = chartHover.get();
      return hover?.editor === editor && hover.chartId === chartId ? hover : null;
    },
    [editor, chartId]
  );
}

export function useSelectedAreaNames(editor: Editor, queryId?: TLShapeId) {
  const names = useComputed<string[]>(
    "SQL chart inputs",
    () => {
      const query = queryId && editor.getShape<SQLTextAreaShape>(queryId);
      return query ? (getSelectedAreaSource(editor, query.props.text, query)?.relations ?? []) : [];
    },
    { isEqual: (a: string[], b: string[]) => a.length === b.length && a.every((name, index) => name === b[index]) },
    [editor, queryId]
  );
  return useValue(names);
}

export function navigateToSelectedArea(editor: Editor, queryId: TLShapeId) {
  const query = editor.getShape<SQLTextAreaShape>(queryId);
  if (query?.type !== "sql-text-area") return;
  const chart = getSelectedAreaSource(editor, query.props.text, query)?.chart;
  if (chart) navigateToChart(editor, chart.id);
}

function navigateToChart(editor: Editor, chartId: TLShapeId) {
  const bounds = editor.getShapePageBounds(chartId);
  if (!bounds) return;
  editor.setEditingShape(null);
  editor.select(chartId);
  editor.zoomToBounds(bounds, { targetZoom: editor.getZoomLevel(), animation: { duration: 200 } });
}
