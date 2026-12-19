import { analyzeQuery } from "@polyglot-sql/sdk";
import type { Editor, TLShapeId } from "tldraw";
import type { DataSourceShape } from "../DataSource/data-source-types";
import { getRemoteSourceMetadata } from "../DataSource/remote-source-metadata";
import { extractTableNames } from "../util/parseSql.ts";
import type { ComputeShape } from "../Python/types";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import { getSelectedAreaSource } from "./selected-area";
import { sqlPageShapes } from "./sqlPageShapes.ts";
import { getSQLKnobs } from "../Knob/knobSQL";

export type SQLDependencyShape = ComputeShape | DataSourceShape;
export type AreaInput = NonNullable<ReturnType<typeof getSelectedAreaSource>>;

// Keep knob arrows when repairing a chart link, just as on manual execution.
export function queryUpstreamIds(editor: Editor, sql: string, immediateUpstreamIds: TLShapeId[]) {
  return Array.from(new Set([...immediateUpstreamIds, ...getSQLKnobs(editor, sql).map((knob) => knob.id)]));
}

export function hasBigQueryDependency(dependencies: SQLDependencyShape[]): boolean {
  return dependencies.some(
    (source) =>
      source.type === "data-source" && getRemoteSourceMetadata(source)?.sourceType?.toLowerCase() === "bigquery"
  );
}

export function getOrderedDependenciesForSQL(
  editor: Editor,
  currentText: string,
  shapeId?: TLShapeId
): {
  orderedDependencies: SQLDependencyShape[];
  immediateUpstreamIds: TLShapeId[];
  immediateSQLInputs: SQLDependencyShape[];
  areaInputs: AreaInput[];
} {
  const orderedDependencies: SQLDependencyShape[] = [];
  const areaInputs: AreaInput[] = [];
  const visited = new Set<TLShapeId>();
  const shapes = sqlPageShapes(editor).filter(
    (shape): shape is SQLDependencyShape =>
      shape.type === "sql-text-area" || shape.type === "python-text-area" || shape.type === "data-source"
  );
  const inputNames = (sql: string) => {
    // A local CTE can shadow a Python node. Also account for comma joins,
    // where the second input has no FROM or JOIN keyword of its own.
    if (/\bwith\b|\bfrom\b[^;]*,/i.test(sql) && shapes.some((shape) => shape.type === "python-text-area")) {
      const result = analyzeQuery(sql, "duckdb");
      if (result.success && result.analysis) return result.analysis.baseTables.map((table) => table.name);
    }
    return extractTableNames(sql);
  };
  const resolveInputs = (sql: string, context?: SQLTextAreaShape) => {
    const area = getSelectedAreaSource(editor, sql, context);
    if (area) areaInputs.push(area);
    const inputs = inputNames(sql)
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
    if (visited.has(currentShape.id)) return;
    visited.add(currentShape.id);

    // Saved arrows can lag behind SQL edits or point to deleted nodes.
    if (currentShape.type === "sql-text-area") {
      for (const upstreamShape of resolveInputs(currentShape.props.text, currentShape).inputs) {
        getOrderedDeps(upstreamShape);
      }
    }

    orderedDependencies.push(currentShape);
  };

  const { inputs: immediateSQLInputs, canvasIds: immediateUpstreamIds } = resolveInputs(
    currentText,
    shapeId ? editor.getShape<SQLTextAreaShape>(shapeId) : undefined
  );

  for (const upstreamShape of immediateSQLInputs) {
    getOrderedDeps(upstreamShape);
  }

  return { orderedDependencies, immediateUpstreamIds, immediateSQLInputs, areaInputs };
}
