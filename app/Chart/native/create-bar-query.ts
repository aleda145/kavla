import { createShapeId, type Editor, type TLShapeId } from "tldraw";
import type { LocalServerContextType } from "../../client/localServer/types";
import { cancelPendingAutoPlacement, getAdjacentPlacement } from "../../client/canvas/autoPlacement";
import { executeSQLShape } from "../../SQLTextArea/executeSQLShape";
import { isComputeShape } from "../../Python/types";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { getUniqueName } from "../../util/getUniqueName";
import { connectShapes, disconnectShapes } from "../../util/shapeConnections";
import type { ChartShape } from "../chart-shape-types";
import { barQuery, type GroupBarsBy } from "./bar-query";

export async function createBarQuery(
  editor: Editor,
  data: LocalServerContextType,
  chart: ChartShape,
  mode: GroupBarsBy,
  signal: AbortSignal
) {
  signal.throwIfAborted();
  const current = editor.getShape<ChartShape>(chart.id);
  if (!current || current.props !== chart.props || chart.props.chartType !== "bar")
    throw new Error("The chart configuration changed.");
  const source = editor.getShape(chart.props.sourceShapeId as TLShapeId);
  if (!isComputeShape(source) || source.props.stale || source.props.isRunning || source.props.isDirty)
    throw new Error("Run the source query before grouping its rows.");
  if (editor.getIsReadonly() || editor.isShapeOrAncestorLocked(chart.id) || editor.isShapeOrAncestorLocked(source.id))
    throw new Error("Unlock the chart and its source to create a grouped query.");
  const { sql, output } = barQuery(
    { name: source.props.name, schema: source.props.outputSchema ?? [] },
    chart.props,
    mode
  );
  const bounds = editor.getShapePageBounds(current);
  if (!bounds) throw new Error("The chart cannot be positioned on the canvas.");
  const target = getAdjacentPlacement(editor, current, { w: bounds.w, h: bounds.h }, source.id, "RIGHT", "away");
  // Translate the page-space bounds while keeping the chart's rotation and parent.
  const origin = editor.getShapePageTransform(current).applyToPoint({ x: 0, y: 0 });
  const position = editor.getPointInParentSpace(current, {
    x: origin.x + target.x - bounds.x,
    y: origin.y + target.y - bounds.y,
  });
  const mark = editor.markHistoryStoppingPoint("group bar chart in SQL");
  const queryId = createShapeId();
  try {
    editor.run(() => {
      editor.createShape<SQLTextAreaShape>({
        id: queryId,
        type: "sql-text-area",
        parentId: current.parentId,
        x: current.x,
        y: current.y,
        rotation: current.rotation,
        meta: { autoPlacement: false },
        props: {
          name: getUniqueName(editor, `${source.props.name}_grouped`),
          text: sql,
          w: current.props.w,
          h: current.props.h,
          isManuallyResized: true,
          isDirty: true,
          showTable: false,
        },
      });
      disconnectShapes(editor, source.id, chart.id);
      editor.updateShape<ChartShape>({
        id: chart.id,
        type: chart.type,
        x: position.x,
        y: position.y,
        props: { sourceShapeId: queryId, y: output, barAggregation: "none", limit: null },
      });
      connectShapes(editor, source.id, queryId);
      connectShapes(editor, queryId, chart.id);
      cancelPendingAutoPlacement(editor, chart.id);
    });
  } catch (error) {
    editor.bailToMark(mark);
    throw error;
  }
  // If execution fails the editable SQL node remains in place for correction and retry.
  const result = await executeSQLShape(editor, data, queryId, sql, signal, {
    createMissingKnobs: false,
    includeSampleRows: false,
  });
  if (!result.success) throw new Error(result.error || "Could not run the grouped query.");
  return queryId;
}
