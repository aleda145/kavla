import type { Editor, TLShapeId } from "tldraw";
import type { ChartShape } from "../chart-shape-types";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { buildRemoteSQLFromDag, walkSQLDag } from "../../SQLTextArea/walkSQLDag";
import { supportsChartSelections } from "../../SQLTextArea/restoreRemoteQueryView";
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
  const { error, isRunning, lastRunStats, name } = query.props;
  if (isRunning) return null;
  if (error) throw new UpstreamChartError(error, query.id);
  if (!lastRunStats)
    throw new UpstreamChartError(`No successful run is recorded for “${name}”. Run the query.`, query.id);
  // Match the CLI's existing result-view naming contract. Querying this view
  // preserves the prepared native/federated execution route and document session.
  const resultId = query.id.replaceAll("'", "''");
  const resultSQL = `SELECT * FROM query_table('_kavla_result_' || substr(sha256('${resultId}'), 1, 32))`;
  const limit = chart.props.limit;
  const rowLimit = limit === null ? "" : ` LIMIT ${Math.max(1, Math.floor(limit))}`;
  return {
    id: query.id,
    name,
    sql: resultSQL + rowLimit,
    revision: JSON.stringify([query.id, lastRunStats, query.meta.nativeQueryRevision, limit]),
    schema: query.props.outputSchema ?? [],
  };
}

export function chartSelectionInput(
  editor: Editor,
  source: NonNullable<ReturnType<typeof scatterSource>>,
  limit: number | null
) {
  const saved = editor.getShape<SQLTextAreaShape>(source.id)?.meta.lastQueryResult;
  const fallback =
    saved && typeof saved === "object" && "selectable" in saved && saved.selectable
      ? { sql: source.sql, revision: null }
      : null;
  if (saved && !fallback) return null;
  try {
    return legacySelectionInput(editor, source, limit) ?? fallback;
  } catch {
    // A saved plot can still be displayed if the old selection revision cannot be recovered.
    return fallback;
  }
}

function legacySelectionInput(
  editor: Editor,
  source: NonNullable<ReturnType<typeof scatterSource>>,
  limit: number | null
) {
  const reference = `SELECT * FROM ${identifier(source.name)}`;
  const result = walkSQLDag(editor, reference);
  if (!result.ok) return null;
  const { orderedDependencies } = result.plan;
  if (orderedDependencies.some((d) => d.type === "sql-text-area" && d.props.isDirty)) return null;
  const expanded = buildRemoteSQLFromDag(reference, orderedDependencies, editor);
  if (!supportsChartSelections(expanded, orderedDependencies)) return null;
  return {
    sql: source.sql,
    // Older drawings store a revision derived from the expanded SQL.
    revision: JSON.stringify([
      expanded,
      orderedDependencies.map((d) => (d.type === "sql-text-area" ? d.props.lastRunStats : getRemoteSourceMetadata(d))),
      ...(limit === null ? [] : [limit]),
      ...orderedDependencies.flatMap((d) =>
        d.type === "sql-text-area" && typeof d.meta.nativeQueryRevision === "string"
          ? [[d.id, d.meta.nativeQueryRevision]]
          : []
      ),
    ]),
  };
}

export function hasChartQueryDrafts(editor: Editor, queryId: TLShapeId) {
  const query = editor.getShape<SQLTextAreaShape>(queryId);
  if (!query || query.props.isDirty) return true;
  try {
    const result = walkSQLDag(editor, query.props.text, query.id);
    if (
      !result.ok ||
      result.plan.orderedDependencies.some(
        (d) => d.type === "sql-text-area" && (d.props.isDirty || d.props.isRunning || d.props.error)
      )
    )
      return true;
    const saved = query.meta.lastQueryResult;
    const execution = saved && typeof saved === "object" && "execution" in saved ? saved.execution : null;
    return Boolean(
      execution &&
      typeof execution === "object" &&
      "sql" in execution &&
      execution.sql !== buildRemoteSQLFromDag(query.props.text, result.plan.orderedDependencies, editor, query.id)
    );
  } catch {
    return true;
  }
}
