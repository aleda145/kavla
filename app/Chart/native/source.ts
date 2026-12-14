import type { Editor, TLShapeId } from "tldraw";
import type { ChartShape } from "../chart-shape-types";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { buildRemoteSQLFromDag, walkSQLDag } from "../../SQLTextArea/walkSQLDag";
import { supportsChartSelections } from "../../SQLTextArea/restoreRemoteQueryView";
import { UpstreamChartError } from "./chart-error";
import { identifier } from "./selection";
import type { SQLDependencyShape } from "../../SQLTextArea/sqlDependencies";
import { getRemoteSourceMetadata } from "../../DataSource/remote-source-metadata";
import { ast, Dialect, parse } from "@polyglot-sql/sdk";

const predicateNodes = new Set([
  "and",
  "or",
  "not",
  "paren",
  "eq",
  "neq",
  "lt",
  "lte",
  "gt",
  "gte",
  "is_null",
  "between",
  "in",
  "like",
  "i_like",
  "neg",
  "boolean",
  "null",
]);

// The caller has matched SELECT * FROM one upstream name followed immediately by WHERE.
// Only recognize comparisons of real columns and literals. Unknown syntax uses one snapshot.
function simpleFilter(shape: SQLTextAreaShape) {
  const parsed = parse(shape.props.text, Dialect.DuckDB);
  const root = parsed.ast?.[0];
  if (!parsed.success || parsed.ast?.length !== 1 || !root || !("select" in root)) return false;
  const { where_clause, expressions, from, ...modifiers } = root.select;
  if (!where_clause || expressions.length !== 1 || !from) return false;
  if (Object.values(modifiers).some((value) => (Array.isArray(value) ? value.length > 0 : Boolean(value))))
    return false;
  const columns = new Set(shape.props.outputSchema?.map((field) => field.name.toLowerCase()));
  return (
    ast.findAll(where_clause.this, (node) => {
      if ("column" in node) return !columns.has(node.column.name.name.toLowerCase());
      if ("literal" in node) return !["number", "string", "date", "timestamp"].includes(node.literal.literal_type);
      return !predicateNodes.has(ast.getExprType(node));
    }).length === 0
  );
}

function passThroughTable(dependencies: SQLDependencyShape[]) {
  const [first, ...rest] = dependencies;
  if (first?.type !== "data-source" || (first.props.samplePercent ?? 100) !== 100) return;
  const remote = getRemoteSourceMetadata(first);
  if (remote?.sourceType !== "duckdb") return;
  const parts = remote.remoteTableRef.split(".");
  if ((parts.length !== 2 && parts.length !== 3) || parts[0] !== remote.sourceName || parts.some((part) => !part))
    return;

  let name = first.props.name;
  let filtered = false;
  for (const shape of rest) {
    if (shape.type !== "sql-text-area" || shape.props.isDirty || shape.props.isRunning || shape.props.error) return;
    const match = /^\s*SELECT\s+\*\s+FROM\s+("(?:[^"]|"")*"|[a-z_][a-z_0-9]*)(\s+WHERE\b[\s\S]+)?\s*;?\s*$/i.exec(
      shape.props.text
    );
    if (!match) return;
    const reference = match[1].startsWith('"') ? match[1].slice(1, -1).replaceAll('""', '"') : match[1];
    if (reference.toLowerCase() !== name.toLowerCase()) return;
    if (match[2]) {
      if (!simpleFilter(shape)) return;
      filtered = true;
    }
    name = shape.props.name;
  }
  return { table: remote.remoteTableRef, filtered };
}

// A chart still shows its last successful result while the SQL shapes have drafts.
export function savedScatterTable(editor: Editor, queryId: TLShapeId) {
  const query = editor.getShape<SQLTextAreaShape>(queryId);
  if (!query || query.props.isDirty) return;
  try {
    const dag = walkSQLDag(editor, query.props.text, query.id, { skipBigQueryKnobValues: true });
    if (!dag.ok) return;
    const { orderedDependencies } = dag.plan;
    const candidate = passThroughTable([...orderedDependencies, query]);
    if (!candidate) return;
    const expanded = buildRemoteSQLFromDag(query.props.text, orderedDependencies, editor, query.id);
    const saved = query.meta.lastQueryResult;
    if (saved) {
      const execution = typeof saved === "object" && "execution" in saved ? saved.execution : null;
      if (!execution || typeof execution !== "object" || !("sql" in execution) || execution.sql !== expanded) return;
    }
    return candidate.filtered ? { table: candidate.table, sql: expanded } : candidate.table;
  } catch {
    // The prepared result can outlive a dependency used by its original SQL.
    return undefined;
  }
}

export function chartSourceRevision(query: SQLTextAreaShape, limit: number | null) {
  return JSON.stringify([query.id, query.props.lastRunStats, query.meta.nativeQueryRevision, limit]);
}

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
    rowCount: lastRunStats.rowCount,
    revision: chartSourceRevision(query, limit),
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
