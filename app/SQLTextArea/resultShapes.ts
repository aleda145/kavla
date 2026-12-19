import { createShapeId, type Editor, type TLShapeId } from "tldraw";
import { getFallbackNodePosition } from "../client/canvas/fallbackNodePosition";
import { isComputeShape, type ComputeShape } from "../Python/types";
import { connectShapes } from "../util/shapeConnections";

export function ensureResultTable(editor: Editor, id: TLShapeId) {
  const shape = editor.getShape(id);
  if (!isComputeShape(shape) || !shape.props.showTable) return;
  const linkedId = shape.props.linkedTableId;
  if (linkedId && editor.getShape(linkedId as TLShapeId)?.type === "sql-result-table") return;
  const tableId = createShapeId();
  editor.createShape({
    id: tableId,
    type: "sql-result-table",
    ...getFallbackNodePosition(editor, id, "below"),
    props: { sourceShapeId: id, w: 400, h: 300 },
  });
  editor.updateShape<ComputeShape>({ id, type: shape.type, props: { linkedTableId: tableId } });
  connectShapes(editor, id, tableId);
}

export function createResultChart(editor: Editor, id: TLShapeId) {
  const chartId = createShapeId();
  editor.createShape({
    type: "chart-shape",
    id: chartId,
    ...getFallbackNodePosition(editor, id, "above", 400),
    props: {
      sourceShapeId: id,
      chartType: "scatter",
      x: null,
      y: null,
      color: null,
      yAxisScale: "default",
      isStacked: false,
      limit: null,
      w: 600,
      h: 400,
    },
  });
  connectShapes(editor, id, chartId);
}
