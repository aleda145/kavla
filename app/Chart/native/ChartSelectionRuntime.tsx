import type { Editor, RecordsDiff, TLPageId, TLRecord, TLShapeId } from "tldraw";
import { getSelectedAreaSource, selectedAreaChartId } from "../../SQLTextArea/selected-area";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { getOrderedDependenciesForSQL, queryUpstreamIds, type AreaInput } from "../../SQLTextArea/sqlDependencies";
import { setShapeUpstreamConnections } from "../../util/shapeConnections";
import type { ChartShape } from "../chart-shape-types";
import { chartAreaValue, chartQuerySelections, watchChartPreviews } from "./chart-selection";
import { chartSourceRevision } from "./source";

export function createChartSelectionRuntime(editor: Editor, pageId: TLPageId, schedule: (delay: number) => void) {
  const changedCharts = new Set<TLShapeId>();
  const relinked = new Set<TLShapeId>();
  const dispose = watchChartPreviews(editor, (id) => {
    changedCharts.add(id);
    schedule(0);
  });

  function onChange(changes: RecordsDiff<TLRecord>) {
    let linksChanged = false;
    let selectionChanged = false;
    for (const record of [...Object.values(changes.added), ...Object.values(changes.removed)]) {
      if (record.typeName !== "shape") continue;
      if (record.type === "chart-shape") {
        changedCharts.add(record.id);
        linksChanged = true;
      }
    }
    for (const [before, after] of Object.values(changes.updated)) {
      // Undo can restore the old page-level representation. Refresh only its recorded owners.
      if (
        before.typeName === "page" &&
        after.typeName === "page" &&
        after.id === pageId &&
        (before.meta.selectedAreaChartId !== after.meta.selectedAreaChartId ||
          before.meta.nativeSelection !== after.meta.nativeSelection)
      ) {
        for (const id of [before.meta.selectedAreaChartId, after.meta.selectedAreaChartId]) {
          if (typeof id !== "string") continue;
          changedCharts.add(id as TLShapeId);
          selectionChanged = true;
        }
      }
      if (before.typeName !== "shape" || after.typeName !== "shape") continue;
      if (before.type === "chart-shape" && after.type === "chart-shape") {
        const a = before as ChartShape;
        const b = after as ChartShape;
        const sourceChanged = a.props.sourceShapeId !== b.props.sourceShapeId || a.props.limit !== b.props.limit;
        const drawingChanged = a.meta.nativeSelection !== b.meta.nativeSelection;
        if (sourceChanged || drawingChanged) {
          selectionChanged ||= drawingChanged;
          changedCharts.add(b.id);
          linksChanged ||= sourceChanged;
        }
      }
      if (before.type === "sql-text-area" && after.type === "sql-text-area") {
        const a = before as SQLTextAreaShape;
        const b = after as SQLTextAreaShape;
        const oldChartId = selectedAreaChartId(a);
        const chartId = selectedAreaChartId(b);
        if (chartId && chartId !== oldChartId && (oldChartId || (b.props.lastRunStats && !b.props.isRunning))) {
          relinked.add(b.id);
          linksChanged = true;
        }
      }
    }
    return { linksChanged, selectionChanged };
  }

  function reconnect(query: SQLTextAreaShape) {
    const { immediateUpstreamIds } = getOrderedDependenciesForSQL(editor, query.props.text, query.id);
    setShapeUpstreamConnections(editor, query.id, queryUpstreamIds(editor, query.props.text, immediateUpstreamIds));
  }

  function reconcile(queries: SQLTextAreaShape[]) {
    // Pin handwritten references as soon as their chart is unambiguous. Older documents
    // also need their snapshot and direct source arrow replaced with the chart link.
    for (const query of queries) {
      if (typeof query.meta.selectedAreaChartId === "string") {
        const upstream = query.props.upstreamShapeIds;
        if (upstream?.includes(query.meta.selectedAreaChartId)) continue;
        const area = getSelectedAreaSource(editor, query.props.text, query);
        if (area?.chart && area.source?.id !== query.id) {
          // A page-wide selection could leave a materialized result linked to another chart.
          if (
            query.props.lastRunStats &&
            upstream?.some((id) => editor.getShape(id as TLShapeId)?.type === "chart-shape")
          )
            changedCharts.add(area.chart.id);
          editor.run(() => reconnect(query), { history: "ignore", ignoreShapeLock: true });
        }
        continue;
      }
      const chartId = selectedAreaChartId(query);
      const area = getSelectedAreaSource(editor, query.props.text, query);
      const chart = area?.chart ?? (chartId ? editor.getShape<ChartShape>(chartId) : undefined);
      if (chart?.type !== "chart-shape") continue;
      if (!chartId && chart.props.sourceShapeId === query.id) continue;
      if (
        chartId &&
        area &&
        (query.meta.nativeSelection !== chartAreaValue(editor, chart) ||
          query.meta.selectedAreaLimit !== chart.props.limit)
      ) {
        changedCharts.add(chart.id);
      }
      editor.run(
        () => {
          editor.updateShape({
            id: query.id,
            type: query.type,
            meta: {
              ...query.meta,
              selectedAreaChartId: chartId ?? chart.id,
              nativeSelection: null,
              selectedAreaLimit: null,
            },
          });
          if (area) reconnect(query);
        },
        { history: "ignore", ignoreShapeLock: true }
      );
    }

    const charts = new Set(changedCharts);
    const links = new Set(relinked);
    changedCharts.clear();
    relinked.clear();
    return (id: TLShapeId, inputs: AreaInput[]) =>
      links.has(id) || inputs.some(({ chartId }) => chartId && charts.has(chartId));
  }

  function waitingForPlot(id: TLShapeId, inputs: AreaInput[], scheduled: ReadonlySet<TLShapeId>) {
    // A drawing is relative to its plot. NativeChart will publish the new selection
    // after plotting the new source, which queues this query and its SQL consumers again.
    return inputs.some(({ chart, source }) => {
      if (!chart || !source || source.id === id || editor.isShapeOrAncestorLocked(chart.id)) return false;
      const drawings = chartQuerySelections(editor, chart);
      if (!drawings.length) return false;
      if (scheduled.has(source.id) || source.props.isRunning) return true;
      // SQL may have finished while another branch is still waiting for its plot.
      const revision = chartSourceRevision(source, chart.props.limit);
      return drawings.some((drawing) => drawing.sourceRevision !== revision);
    });
  }

  return { onChange, reconcile, waitingForPlot, dispose };
}
