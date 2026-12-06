import type { Editor, TLShape, TLShapeId } from "tldraw";
import type { SQLTextAreaShape } from "../SQLTextArea/sql-text-area-types";
import { getOrderedDependenciesForSQL } from "../SQLTextArea/sqlDependencies";

export type ShapeQueryStatus = "orphaned" | "stale" | null;

export function getShapeQueryStatus(editor: Editor, shapeId: TLShapeId): ShapeQueryStatus {
  const shape = editor.getShape(shapeId);
  if (!shape) return null;
  const visited = new Set<string>();
  const isOrphaned = (current: TLShape): boolean => {
    if (visited.has(current.id)) return false;
    visited.add(current.id);
    const inputs =
      current.type === "sql-text-area"
        ? ((current as SQLTextAreaShape).props.upstreamShapeIds ?? [])
        : "sourceShapeId" in current.props && typeof current.props.sourceShapeId === "string"
          ? [current.props.sourceShapeId]
          : [];
    return inputs.some((id) => {
      const input = editor.getShape(id as TLShapeId);
      return !input || isOrphaned(input);
    });
  };
  if (isOrphaned(shape)) return "orphaned";
  const query =
    shape.type === "sql-text-area"
      ? shape
      : "sourceShapeId" in shape.props && typeof shape.props.sourceShapeId === "string"
        ? editor.getShape(shape.props.sourceShapeId as TLShapeId)
        : undefined;
  return query?.type === "sql-text-area" && (query as SQLTextAreaShape).props.stale ? "stale" : null;
}

export function markDownstreamQueriesStale(editor: Editor, sourceId: TLShapeId) {
  const shapes = editor.getCurrentPageShapes();
  const queries = shapes.filter((shape): shape is SQLTextAreaShape => shape.type === "sql-text-area");
  const consumers = new Map<string, TLShapeId[]>();
  const addEdge = (input: string, consumer: TLShapeId) => {
    const outputs = consumers.get(input);
    if (outputs) outputs.push(consumer);
    else consumers.set(input, [consumer]);
  };
  // Selection queries read through their chart to the SQL that produced its points.
  for (const shape of shapes) {
    if (shape.type === "chart-shape" && "sourceShapeId" in shape.props && typeof shape.props.sourceShapeId === "string")
      addEdge(shape.props.sourceShapeId, shape.id);
  }
  for (const query of queries) {
    const inputs = new Set(query.props.upstreamShapeIds ?? []);
    try {
      // Saved arrows can lag behind SQL edits.
      const { immediateUpstreamIds } = getOrderedDependenciesForSQL(editor, query.props.text, query.id);
      for (const id of immediateUpstreamIds) inputs.add(id);
    } catch {
      // A broken chart selection in another query still has its last successful inputs.
    }
    for (const input of inputs) addEdge(input, query.id);
  }
  const affected = new Set([sourceId]);
  for (const id of affected) {
    for (const consumer of consumers.get(id) ?? []) affected.add(consumer);
  }
  editor.updateShapes<SQLTextAreaShape>(
    queries
      .filter((query) => query.id !== sourceId && affected.has(query.id) && !query.props.stale)
      .map((query) => ({ id: query.id, type: "sql-text-area", props: { stale: true } }))
  );
}
