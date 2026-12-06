import type { Editor, TLShapeId } from "tldraw";
import type { ChartShape } from "../chart-shape-types";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { buildRemoteSQLFromDag, walkSQLDag } from "../../SQLTextArea/walkSQLDag";
import { UpstreamChartError } from "./chart-error";
import { identifier } from "./selection";
import { getRemoteSourceMetadata } from "../../DataSource/remote-source-metadata";

export function scatterSource(editor: Editor, chart: ChartShape) {
  const { sourceShapeId } = chart.props;
  if (!sourceShapeId) throw new Error("This chart has no source. Connect a SQL query.");
  const source = editor.getShape(sourceShapeId as TLShapeId);
  if (!source) throw new Error(`The saved source query could not be found (${sourceShapeId}).`);
  if (source.type !== "sql-text-area")
    throw new Error(`The saved source is a “${source.type}” shape. Connect a SQL query.`);
  const query = source as SQLTextAreaShape;
  const reference = `SELECT * FROM ${identifier(query.props.name)}`;
  const result = walkSQLDag(editor, reference);
  if (!result.ok) throw new UpstreamChartError(result.error.message);
  const { orderedDependencies } = result.plan;
  // Native remote dialects cannot safely be wrapped in a DuckDB polygon query.
  // Avoid automatically re-running potentially chargeable BigQuery queries.
  const canSelect = !orderedDependencies.some(
    (d) =>
      d.type === "data-source" &&
      !["duckdb", "csv", "parquet", "directory"].includes(getRemoteSourceMetadata(d)?.sourceType ?? "")
  );
  for (const dependency of orderedDependencies) {
    if (dependency.type !== "sql-text-area") continue;
    if (dependency.props.isRunning) return null;
    const { error, isDirty, lastRunStats, name } = dependency.props;
    if (!isDirty && lastRunStats) continue;
    if (error) throw new UpstreamChartError(error, dependency.id);
    if (!lastRunStats)
      throw new UpstreamChartError(`No successful run is recorded for “${name}”. Run the query.`, dependency.id);
    throw new UpstreamChartError(`The result for “${name}” is out of date. Run the query again.`, dependency.id);
  }
  const expanded = buildRemoteSQLFromDag(reference, orderedDependencies, editor);
  // Match the CLI's existing result-view naming contract. Querying this view
  // preserves the prepared native/federated execution route and document session.
  const resultId = query.id.replaceAll("'", "''");
  const resultSQL = `SELECT * FROM query_table('_kavla_result_' || substr(sha256('${resultId}'), 1, 32))`;
  const limit = chart.props.limit;
  const rowLimit = limit === null ? "" : ` LIMIT ${Math.max(1, Math.floor(limit))}`;
  const selectable = canSelect && !/\b(?:bigquery_query|postgres_query)\s*\(/i.test(expanded);
  return {
    id: query.id,
    name: query.props.name,
    sql: resultSQL + rowLimit,
    // Live selection counts can run the same local SQL as a downstream selection query,
    // even when a cached plot outlives the session's prepared result view.
    selectionInputSQL: selectable ? expanded + rowLimit : null,
    revision: JSON.stringify([
      expanded,
      orderedDependencies.map((d) => (d.type === "sql-text-area" ? d.props.lastRunStats : getRemoteSourceMetadata(d))),
      ...(limit === null ? [] : [limit]),
      // Runtime and row count can be identical on two runs with different data.
      // Preserve legacy revision strings until a query receives its first token.
      ...orderedDependencies.flatMap((d) =>
        d.type === "sql-text-area" && typeof d.meta.nativeQueryRevision === "string"
          ? [[d.id, d.meta.nativeQueryRevision]]
          : []
      ),
    ]),
    schema: query.props.outputSchema ?? [],
  };
}
