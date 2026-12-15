import type { Editor, TLShapeId } from "tldraw";
import type { ChartShape } from "../chart-shape-types";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { buildRemoteSQLFromDag, walkSQLDag } from "../../SQLTextArea/walkSQLDag";
import { supportsChartSelections } from "../../SQLTextArea/restoreRemoteQueryView";
import { getSelectedAreaSource } from "../../SQLTextArea/selected-area";
import { chartSelectionsForSQL } from "./chart-selection";
import type { VizPlot, VizSession } from "./viz-session";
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

const selectStar = /^\s*SELECT\s+\*\s+FROM\s+("(?:[^"]|"")*"|[a-z_][a-z_0-9]*)(\s+WHERE\b[\s\S]+)?\s*;?\s*$/i;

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
    const match = selectStar.exec(shape.props.text);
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
    if (query.meta.lastQueryResult && executedSQL(query) !== expanded) return;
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
    const sql = executedSQL(query);
    return (
      sql !== null && sql !== buildRemoteSQLFromDag(query.props.text, result.plan.orderedDependencies, editor, query.id)
    );
  } catch {
    return true;
  }
}

function executedSQL(query: SQLTextAreaShape) {
  const saved = query.meta.lastQueryResult;
  const execution = saved && typeof saved === "object" && "execution" in saved ? saved.execution : null;
  return execution && typeof execution === "object" && "sql" in execution ? execution.sql : null;
}

export type LinkedPlot = { plot: VizPlot; sql: string; chartId: TLShapeId; parentPlotId: number };

// A direct chart relation can be previewed as soon as its query starts.
// Verify the SQL actually executed before accepting it as a completed plot.
export async function linkedScatterSource(
  editor: Editor,
  viz: VizSession,
  shape: ChartShape,
  width: number,
  height: number,
  signal: AbortSignal,
  preview?: LinkedPlot,
  resize?: number
): Promise<LinkedPlot | undefined> {
  const { snapshots } = viz;
  if (!shape.props.sourceShapeId || shape.props.limit !== null || !snapshots.size) return;
  const query = editor.getShape<SQLTextAreaShape>(shape.props.sourceShapeId as TLShapeId);
  if (query?.type !== "sql-text-area" || query.props.isDirty || query.props.error) return;
  if (
    preview &&
    !query.props.isRunning &&
    executedSQL(query) === preview.sql &&
    snapshots.get(preview.chartId)?.data.plotId === preview.parentPlotId
  )
    return preview;
  const match = selectStar.exec(query.props.text);
  if (!match || match[2]) return;
  const input = getSelectedAreaSource(editor, query.props.text, query);
  if (!input?.chart || !input.source || input.bindings.length !== 1 || input.chart.props.limit !== null) return;
  const { chart, source } = input;
  const snapshot = snapshots.get(chart.id);
  if (!snapshot || snapshot.revision !== chartSourceRevision(source, null)) return;
  const { data } = snapshot;
  const { x, y, color } = shape.props;
  const relation = input.bindings[0];
  const clustered = relation.kind !== "selection";
  if (
    x !== data.x.field ||
    y !== data.y.field ||
    (clustered && (x.toLowerCase() === "cluster" || y.toLowerCase() === "cluster")) ||
    (color !== null && color !== snapshot.color && !(clustered && color === "cluster")) ||
    (shape.meta.nativeXLog === true) !== (data.x.type === "log") ||
    (shape.meta.nativeYLog === true) !== (data.y.type === "log") ||
    shape.props.yAxisScale === "zero"
  )
    return;

  // A view can evaluate again for every consumer. Only reuse stable,
  // unsampled reads and simple filters over one local source.
  const dag = walkSQLDag(editor, query.props.text, query.id);
  if (!dag.ok) return;
  const deps = dag.plan.orderedDependencies;
  if (deps[0]?.type !== "data-source" || deps.at(-1)?.id !== source.id) return;
  if (getRemoteSourceMetadata(deps[0])?.sourceType !== "duckdb" || (deps[0].props.samplePercent ?? 100) !== 100) return;
  for (const dep of deps.slice(1)) {
    if (dep.type !== "sql-text-area" || dep.props.isDirty || dep.props.isRunning || dep.props.error) return;
    const pass = selectStar.exec(dep.props.text);
    if (!pass || (pass[2] && !simpleFilter(dep))) return;
  }
  const parentSQL = buildRemoteSQLFromDag(source.props.text, deps.slice(0, -1), editor, source.id);
  if (executedSQL(source) !== parentSQL) return;
  const sql = buildRemoteSQLFromDag(query.props.text, deps, editor, query.id);
  if (!query.props.isRunning && executedSQL(query) !== sql) return;
  const regions = chartSelectionsForSQL(editor, chart);
  if (regions.some((area) => area.sourceId !== source.id || area.sourceRevision !== snapshot.revision)) return;
  const plot = await viz.link(
    {
      kind: "link",
      chartId: shape.id,
      parent: chart.id,
      plotId: data.plotId,
      resize,
      relation,
      regions,
      color,
      width,
      height,
    },
    signal
  );
  if (snapshots.get(chart.id)?.data.plotId !== data.plotId) return;
  return plot && { plot, sql, chartId: chart.id, parentPlotId: data.plotId };
}
