import type { Editor, TLShapeId } from "tldraw";
import type { LocalServerContextType } from "../../client/localServer/types";
import { createLinkedQuery } from "../../SQLTextArea/createLinkedQuery";
import { executeSQLShape } from "../../SQLTextArea/executeSQLShape";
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
  const source = editor.getShape<SQLTextAreaShape>(chart.props.sourceShapeId as TLShapeId);
  if (!source || source.type !== "sql-text-area" || source.props.isRunning || source.props.isDirty)
    throw new Error("Run the source query before grouping its rows.");
  if (editor.getIsReadonly() || editor.isShapeOrAncestorLocked(chart.id) || editor.isShapeOrAncestorLocked(source.id))
    throw new Error("Unlock the chart and its source to create a grouped query.");
  const { sql, output } = barQuery(
    { name: source.props.name, schema: source.props.outputSchema ?? [] },
    chart.props,
    mode
  );
  const mark = editor.markHistoryStoppingPoint("group bar chart in SQL");
  let queryId!: TLShapeId;
  try {
    editor.run(() => {
      queryId = createLinkedQuery(
        editor,
        source.id,
        {
          name: getUniqueName(editor, `${source.props.name}_grouped`),
          text: sql,
          isDirty: true,
          showTable: false,
        },
        { focus: false }
      );
      disconnectShapes(editor, source.id, chart.id);
      connectShapes(editor, queryId, chart.id);
      editor.updateShape<ChartShape>({
        id: chart.id,
        type: chart.type,
        props: { sourceShapeId: queryId, y: output, barAggregation: "none", limit: null },
      });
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
