import { createShapeId, type Editor, type TLShapeId } from "tldraw";
import type { ChartShape } from "../../Chart/chart-shape-types";
import type { KnobShape } from "../../Knob/knob-types";
import { getUniqueKnobName } from "../../Knob/createKnobs";
import type { SQLDependencyShape } from "../../SQLTextArea/sqlDependencies";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { comparisonDistributionSQL, getComparisonColumns } from "../../SQLTextArea/selectionComparison";
import { getAutoExpandedSQLShapeSize } from "../../SQLTextArea/sqlShapeSize";
import { getUniqueName } from "../../util/getUniqueName";
import { connectShapes } from "../../util/shapeConnections";
import { getFallbackNodePosition } from "./fallbackNodePosition";

export function createComparison(editor: Editor, inputs: SQLDependencyShape[]): TLShapeId[] {
  if (editor.getIsReadonly()) return [];
  const columns = getComparisonColumns(inputs);
  if (!columns.length)
    throw new Error(
      "The datasets have no common columns with compatible types. Numeric types can differ; numeric and text cannot be mixed."
    );
  const knobName = getUniqueKnobName(editor, "col1");
  const sql = comparisonDistributionSQL(inputs, knobName);
  const queryId = createShapeId();
  const knobId = createShapeId();
  const chartId = createShapeId();
  const created = [queryId, knobId, chartId];
  const position = getFallbackNodePosition(editor, inputs[1].id);
  const size = getAutoExpandedSQLShapeSize(sql);
  editor.markHistoryStoppingPoint("create comparison distribution");
  editor.run(() => {
    // Create the populated knob first so query observers find it immediately.
    editor.createShape<KnobShape>({
      id: knobId,
      type: "knob",
      ...position,
      props: {
        name: knobName,
        kind: "category",
        categoryType: "identifier",
        categoryValue: columns[0].a,
        options: columns.map((column) => column.a),
        numericColumns: columns.filter((column) => column.numeric).map((column) => column.a),
        categoryAll: false,
        allowAll: false,
        inferFromColumn: false,
      },
    });
    editor.createShape<SQLTextAreaShape>({
      id: queryId,
      type: "sql-text-area",
      ...position,
      y: position.y + 190,
      props: {
        ...size,
        name: getUniqueName(editor, "compare_distribution"),
        text: sql,
        showTable: false,
        isDirty: true,
      },
    });
    editor.createShape<ChartShape>({
      id: chartId,
      type: "chart-shape",
      ...position,
      x: position.x + size.w + 60,
      y: position.y + 190,
      props: {
        sourceShapeId: queryId,
        name: getUniqueName(editor, "compare_chart"),
        chartType: "bar",
        x: "bin",
        y: "percent",
        color: "dataset",
        colorOrder: inputs.map((input) => input.props.name),
        isStacked: false,
        yAxisScale: "zero",
        w: 600,
        h: 380,
      },
    });
    for (const input of inputs) connectShapes(editor, input.id, queryId);
    connectShapes(editor, knobId, queryId);
    connectShapes(editor, queryId, chartId);
    editor.select(...created);
  });
  editor.zoomToSelection({ animation: { duration: 250 } });
  editor.getContainer().focus();
  return created;
}
