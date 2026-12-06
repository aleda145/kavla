import { getCompiledDbtModels } from "../Dbt/dbtCompilation";
import { resolveDbtReferences } from "../Dbt/dbtSQL";
import type { Editor, TLShapeId } from "tldraw";
import type { DataSourceShape } from "../DataSource/data-source-types";
import { getRemoteSourceMetadata } from "../DataSource/remote-source-metadata";
import { extractTableNames } from "../util/parseSql.ts";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import { getSelectedAreaSource } from "./selected-area";

export type SQLDependencyShape = SQLTextAreaShape | DataSourceShape;

export function hasBigQueryDependency(dependencies: SQLDependencyShape[]): boolean {
  return dependencies.some(
    (source) =>
      source.type === "data-source" && getRemoteSourceMetadata(source)?.sourceType?.toLowerCase() === "bigquery"
  );
}

export function getOrderedDependenciesForSQL(
  editor: Editor,
  currentText: string,
  shapeId?: TLShapeId,
  compiled: Record<string, string> = getCompiledDbtModels(editor)
): {
  orderedDependencies: SQLDependencyShape[];
  immediateUpstreamIds: TLShapeId[];
  immediateSQLInputs: SQLDependencyShape[];
  cycle?: string;
} {
  const orderedDependencies: SQLDependencyShape[] = [];
  const visiting = new Set<TLShapeId>();
  let cycle: string | undefined;
  const visited = new Set<TLShapeId>();
  const shapes = editor
    .getCurrentPageShapes()
    .filter((shape): shape is SQLDependencyShape => shape.type === "sql-text-area" || shape.type === "data-source");
  const resolveInputs = (sql: string, context?: SQLTextAreaShape) => {
    const area = getSelectedAreaSource(editor, sql, context);
    const inputs = extractTableNames(resolveDbtReferences(editor, sql))
      .filter((name) => !area?.relations.some((relation) => relation === name.toLowerCase()))
      .map((name) => shapes.find((shape) => shape.props.name.toLowerCase() === name.toLowerCase()))
      .filter((shape): shape is SQLDependencyShape => Boolean(shape));
    const canvasIds = inputs.map((shape) => shape.id);
    if (area?.chart) canvasIds.push(area.chart.id);
    // DuckDB expands the query feeding the chart. The canvas edge goes through the chart itself.
    if (area?.source && !inputs.some((shape) => shape.id === area.source!.id)) inputs.push(area.source);
    return { inputs, canvasIds };
  };

  const getOrderedDeps = (currentShape: SQLDependencyShape) => {
    if (visiting.has(currentShape.id)) {
      cycle = `Circular query dependency at ${currentShape.props.name}.`;
      return;
    }
    if (visited.has(currentShape.id)) return;
    visiting.add(currentShape.id);

    // Saved arrows can lag behind SQL edits or point to deleted nodes.
    if (currentShape.type === "sql-text-area") {
      for (const upstreamShape of resolveInputs(compiled[currentShape.id] ?? currentShape.props.text, currentShape).inputs) {
        getOrderedDeps(upstreamShape);
      }
    }

    visiting.delete(currentShape.id);
    visited.add(currentShape.id);
    orderedDependencies.push(currentShape);
  };

  const context = shapeId ? editor.getShape<SQLTextAreaShape>(shapeId) : undefined;
  const currentModel = context
    ? (context.props.text === currentText ? context : undefined)
    : shapes.find(shape => shape.type === "sql-text-area" && shape.props.text === currentText && compiled[shape.id] !== undefined);
  const { inputs: immediateSQLInputs, canvasIds: immediateUpstreamIds } = resolveInputs(
    (currentModel && compiled[currentModel.id]) ?? currentText, context
  );

  for (const upstreamShape of immediateSQLInputs) {
    getOrderedDeps(upstreamShape);
  }

  return { orderedDependencies, immediateUpstreamIds, immediateSQLInputs, cycle };
}
