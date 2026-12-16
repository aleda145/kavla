import type { Editor, TLShapeId } from "tldraw";
import type { ChartShape } from "../chart-shape-types";
import type { SQLTextAreaShape } from "../../SQLTextArea/sql-text-area-types";
import { buildRemoteSQLFromDag, walkSQLDag, type SQLDagExecutionPlan } from "../../SQLTextArea/walkSQLDag";
import { supportsChartSelections } from "../../SQLTextArea/restoreRemoteQueryView";
import { getSelectedAreaSource } from "../../SQLTextArea/selected-area";
import { chartAreaValue, readChartSelections } from "./chart-selection";
import { coordinateLimit } from "./scatter-coordinates";
import type { ChainStep, VizPlot, VizSession } from "./viz-session";
import { UpstreamChartError } from "./chart-error";
import { identifier } from "./selection";
import type { getOrderedDependenciesForSQL, SQLDependencyShape } from "../../SQLTextArea/sqlDependencies";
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
function simpleFilter(shape: SQLTextAreaShape, sql: string) {
  const parsed = parse(sql, Dialect.DuckDB);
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

// Recognize the chart's Order by X action for source validation only.
// Always load the executed, ordered view. A linked child with its own ORDER BY
// must also read its view instead of inheriting the parent's row order.
const orderByColumn = /\s+ORDER\s+BY\s+(?:"(?:[^"]|"")+"|[a-z_][a-z_0-9]*)(?:\s+(?:ASC|DESC))?\s*;?\s*$/i;

function scatterTableRef(first: SQLDependencyShape | undefined) {
  if (first?.type !== "data-source" || (first.props.samplePercent ?? 100) !== 100) return;
  const remote = getRemoteSourceMetadata(first);
  if (remote?.sourceType !== "duckdb") return;
  const parts = remote.remoteTableRef.split(".");
  if ((parts.length !== 2 && parts.length !== 3) || parts[0] !== remote.sourceName || parts.some((part) => !part))
    return;
  return remote.remoteTableRef;
}

function passThroughTable(editor: Editor, dependencies: SQLDependencyShape[]) {
  const [first, ...rest] = dependencies;
  const table = scatterTableRef(first);
  if (!table) return;
  let previous = first;
  let filtered = false;
  let useView = false;
  for (const shape of rest) {
    if (shape.type !== "sql-text-area" || shape.props.isDirty || shape.props.isRunning || shape.props.error) return;
    const unordered = shape.props.text.replace(orderByColumn, "");
    if (unordered !== shape.props.text) useView = true;
    const match = selectStar.exec(unordered);
    if (!match) return;
    const reference = match[1].startsWith('"') ? match[1].slice(1, -1).replaceAll('""', '"') : match[1];
    if (reference.toLowerCase() !== previous.props.name.toLowerCase()) {
      const input = getSelectedAreaSource(editor, shape.props.text, shape);
      if (
        input?.source?.id !== previous.id ||
        input.chart?.props.limit !== null ||
        input.bindings.length !== 1 ||
        input.bindings[0].kind !== "selection"
      )
        return;
      useView = true;
    }
    if (match[2]) {
      if (!simpleFilter(shape, unordered)) return;
      filtered = true;
    }
    previous = shape;
  }
  return { table, filtered, useView };
}

// A chart still shows its last successful result while the SQL shapes have drafts.
export function savedPlotSource(editor: Editor, queryId: TLShapeId) {
  const query = editor.getShape<SQLTextAreaShape>(queryId);
  if (!query || query.props.isDirty) return;
  try {
    const dag = walkSQLDag(editor, query.props.text, query.id, { skipBigQueryKnobValues: true });
    if (!dag.ok) return;
    const { orderedDependencies } = dag.plan;
    const candidate = passThroughTable(editor, [...orderedDependencies, query]);
    if (!candidate) return;
    if (candidate.useView && (query.props.lastRunStats?.rowCount ?? Infinity) > coordinateLimit) return;
    const expanded = buildRemoteSQLFromDag(query.props.text, orderedDependencies, editor, query.id);
    if (query.meta.lastQueryResult && executedSQL(query) !== expanded) return;
    // Load the selected or sorted view once. Never route it to the base table's
    // separate stats and density scans, even when the cache is bypassed.
    if (candidate.useView) return { coordinateSource: true };
    return { scatterTable: candidate.filtered ? { table: candidate.table, sql: expanded } : candidate.table };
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

// Plot reuse and lazy query registration must agree on which source and
// selection the generated SQL reads. Never infer this from row counts alone.
function linkedPlotInput(editor: Editor, viz: VizSession, query: SQLTextAreaShape, deps?: SQLDependencyShape[]) {
  const match = selectStar.exec(query.props.text);
  if (!match || match[2]) return;
  const input = getSelectedAreaSource(editor, query.props.text, query);
  if (!input?.chart || !input.source || input.bindings.length !== 1 || input.chart.props.limit !== null) return;
  const { chart, source } = input;
  const snapshot = viz.snapshots.get(chart.id);
  if (!snapshot || snapshot.revision !== chartSourceRevision(source, null)) return;
  const { data } = snapshot;
  const relation = input.bindings[0];
  // A view can evaluate again for every consumer. Only reuse stable,
  // unsampled reads and simple filters over one local source.
  if (!deps) {
    const dag = walkSQLDag(editor, query.props.text, query.id);
    if (!dag.ok) return;
    deps = dag.plan.orderedDependencies;
  }
  const table = scatterTableRef(deps[0]);
  if (!table || deps.at(-1)?.id !== source.id) return;
  for (const dep of deps.slice(1)) {
    if (dep.type !== "sql-text-area" || dep.props.isDirty || dep.props.isRunning || dep.props.error) return;
    const unordered = dep.props.text.replace(orderByColumn, "");
    const pass = selectStar.exec(unordered);
    if (!pass || (pass[2] && !simpleFilter(dep, unordered))) return;
  }
  const parentSQL = buildRemoteSQLFromDag(source.props.text, deps.slice(0, -1), editor, source.id);
  if (executedSQL(source) !== parentSQL) return;
  const regions = readChartSelections(chartAreaValue(editor, chart), chart.id);
  if (regions.some((area) => area.sourceId !== source.id || area.sourceRevision !== snapshot.revision)) return;
  return { snapshot, source, deps, table, link: { parent: chart.id, plotId: data.plotId, relation, regions } };
}

export async function chartQueryResult(
  editor: Editor,
  viz: VizSession,
  id: TLShapeId,
  sql: string,
  plan: SQLDagExecutionPlan,
  signal: AbortSignal
) {
  const { sourceName, sourceType } = plan.executionState;
  if (!sourceName || sourceType !== "duckdb" || !viz.snapshots.size) return;
  const query = editor.getShape<SQLTextAreaShape>(id);
  if (!query || query.props.text !== sql) return;
  const input = linkedPlotInput(editor, viz, query, plan.orderedDependencies);
  if (!input) return;
  const { data } = input.snapshot;
  if (data.x.type !== "linear" || data.y.type !== "linear" || data.total !== input.source.props.lastRunStats?.rowCount)
    return;
  // Uploads are immutable. For attachments, verify the underlying physical
  // table even when the immediate input is itself a chart selection.
  const attachedTable = sourceName === "uploaded_files" ? undefined : input.table;
  const rowCount = await viz.linkCount({ ...input.link, attachedTable }, signal);
  if (rowCount === undefined) return;

  // A table needs actual rows even when the worker already knows the total.
  // Check again after the worker reply in case the user opened a table.
  const current = editor.getShape<SQLTextAreaShape>(id);
  if (!current || current.props.text !== sql) return;
  const needsFirstPage = Boolean(
    current.props.showTable ||
    current.props.linkedTableId ||
    editor
      .getCurrentPageShapes()
      .some(
        (shape) =>
          shape.type === "sql-result-table" && "sourceShapeId" in shape.props && shape.props.sourceShapeId === id
      )
  );
  return { rowCount, needsFirstPage };
}

type Plan = ReturnType<typeof getOrderedDependenciesForSQL>;

function compatibleTarget(shape: ChartShape, data: VizPlot, parentColor: string | null, clustered: boolean) {
  const { x, y, color } = shape.props;
  return (
    shape.props.limit === null &&
    (shape.props.chartType === "line" || (shape.props.chartType ?? "scatter") === "scatter") &&
    x === data.x.field &&
    y === data.y.field &&
    !(clustered && (x.toLowerCase() === "cluster" || y.toLowerCase() === "cluster")) &&
    (color === null || color === parentColor || (clustered && color === "cluster")) &&
    (shape.meta.nativeXLog === true) === (data.x.type === "log") &&
    (shape.meta.nativeYLog === true) === (data.y.type === "log") &&
    shape.props.yAxisScale !== "zero"
  );
}

// The scheduler has already resolved every affected query, including the
// branches waiting for an intermediate drawing. Only follow direct SELECT *
// edges between mounted charts with compatible, confirmed overviews.
export function prepareChartChain(
  editor: Editor,
  viz: VizSession,
  query: SQLTextAreaShape,
  plans: Map<TLShapeId, Plan>,
  signal: AbortSignal
) {
  if (plans.size < 2 || viz.snapshots.size < 3 || query.props.isDirty || query.props.error) return;
  const root = linkedPlotInput(editor, viz, query, plans.get(query.id)?.orderedDependencies);
  if (!root || root.snapshot.data.x.type !== "linear" || root.snapshot.data.y.type !== "linear") return;
  const { parent, plotId, regions } = root.link;
  const rootChart = editor.getShape<ChartShape>(parent);
  if (!rootChart) return;
  const initial = chartAreaValue(editor, rootChart);
  const rootSource = root.source.id;
  const revision = root.snapshot.revision;
  const current = new Map<string, () => boolean>();
  current.set(parent, () => {
    const chart = editor.getShape<ChartShape>(parent);
    const source = editor.getShape<SQLTextAreaShape>(rootSource);
    return (
      !!chart &&
      chart.props.sourceShapeId === rootSource &&
      chartAreaValue(editor, chart) === initial &&
      !!source &&
      !source.props.isDirty &&
      !source.props.isRunning &&
      !source.props.error &&
      chartSourceRevision(source, chart.props.limit) === revision &&
      viz.snapshots.get(parent)?.data.plotId === plotId
    );
  });
  const steps: ChainStep[] = [];
  const sorted = [...plans].sort((a, b) => a[1].orderedDependencies.length - b[1].orderedDependencies.length);
  for (const [id, plan] of sorted) {
    const area = plan.areaInputs[0];
    const from = area?.chart;
    if (!from || !plan.immediateUpstreamIds.includes(from.id) || area.bindings.length !== 1) continue;
    if (from.id === parent && id !== query.id) continue;
    if (from.id !== parent && !chartAreaValue(editor, from)) continue;
    const upstream = current.get(from.id);
    const snapshot = viz.snapshots.get(from.id);
    const sql = editor.getShape<SQLTextAreaShape>(id);
    if (!upstream || !snapshot || !sql || sql.props.isDirty || sql.props.isRunning || sql.props.error) continue;
    const match = selectStar.exec(sql.props.text);
    if (!match || match[2]) continue;
    const relation = area.bindings[0];
    for (const [chartId, target] of viz.snapshots) {
      if (current.has(chartId)) continue;
      const chart = editor.getShape<ChartShape>(chartId as TLShapeId);
      if (!chart || chart.props.sourceShapeId !== id || editor.isShapeOrAncestorLocked(chart.id)) continue;
      if (!compatibleTarget(chart, snapshot.data, snapshot.color, relation.kind !== "selection")) continue;
      if (target.data.xKind === "category" || target.revision !== chartSourceRevision(sql, null)) continue;
      const drawings = readChartSelections(chartAreaValue(editor, chart), chart.id);
      if (drawings.some((r) => r.sourceRevision !== target.revision || r.series?.kind !== target.data.kind)) continue;
      if (!drawings.length && editor.getCulledShapes().has(chart.id)) continue;
      steps.push({
        chartId,
        parent: from.id,
        relation,
        regions: drawings,
        chartType: chart.props.chartType === "line" ? "line" : "scatter",
        color: chart.props.color,
        width: target.width,
        height: target.height,
      });
      // Rebinding changes domains and source revisions, but the user's
      // outlines, query text and chart configuration must still match.
      const outlines = (c: ChartShape) =>
        JSON.stringify(
          readChartSelections(chartAreaValue(editor, c), c.id).map((r) => [
            r.drawingId,
            r.groupName,
            r.polygon,
            r.holes,
            r.inverted,
          ])
        );
      const original = outlines(chart);
      const initialDrawing = chartAreaValue(editor, chart);
      const settings = JSON.stringify(chart.props);
      current.set(chartId, () => {
        if (signal.aborted || editor.isDisposed || !upstream()) return false;
        const live = editor.getShape<ChartShape>(chart.id);
        const q = editor.getShape<SQLTextAreaShape>(id);
        return (
          !!live &&
          !!q &&
          !q.props.isDirty &&
          !q.props.error &&
          q.props.text === sql.props.text &&
          q.meta.selectedAreaChartId === sql.meta.selectedAreaChartId &&
          JSON.stringify(q.meta.chartRows) === JSON.stringify(sql.meta.chartRows) &&
          JSON.stringify(live.props) === settings &&
          live.meta.nativeXLog === chart.meta.nativeXLog &&
          live.meta.nativeYLog === chart.meta.nativeYLog &&
          !editor.isShapeOrAncestorLocked(chart.id) &&
          (chartAreaValue(editor, live) === initialDrawing || outlines(live) === original)
        );
      });
    }
  }
  if (steps.length >= 2 && !steps.some((s) => viz.hasPreview(s.chartId))) {
    viz.prepareChain({ kind: "chain", parent, plotId, regions, steps }, current, signal);
  }
}

export type LinkedPlot = { plot: VizPlot; sql: string; chartId: TLShapeId; parentPlotId: number };

// A direct chart relation can be previewed as soon as its query starts.
// Verify the SQL actually executed before accepting it as a completed plot.
export async function linkedPlotSource(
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
  const input = linkedPlotInput(editor, viz, query);
  if (!input) return;
  const { snapshot, deps, link } = input;
  const { data } = snapshot;
  const { color } = shape.props;
  if (!compatibleTarget(shape, data, snapshot.color, link.relation.kind !== "selection")) return;

  const sql = buildRemoteSQLFromDag(query.props.text, deps, editor, query.id);
  if (!query.props.isRunning && executedSQL(query) !== sql) return;
  const plot = await viz.link(
    {
      kind: "link",
      chartType: shape.props.chartType === "line" ? "line" : "scatter",
      chartId: shape.id,
      ...link,
      resize,
      color,
      width,
      height,
    },
    signal
  );
  if (snapshots.get(link.parent)?.data.plotId !== data.plotId) return;
  return plot && { plot, sql, chartId: link.parent, parentPlotId: data.plotId };
}
