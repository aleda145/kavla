import { clearRestoredRemoteQueryMetadata, prepareQueryResult } from "./restoreRemoteQueryView";
import { createShapeId, uniqueId, type Editor, type TLShapeId, type TLShapePartial } from "tldraw";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import type { LocalServerContextType } from "../client/localServer/types";
import { walkSQLDag } from "./walkSQLDag";
import { connectShapes, setShapeUpstreamConnections } from "../util/shapeConnections";
import { dispatchSQLShapeRunStarted, dispatchSQLShapeRunFinished, type SQLShapeRunResult } from "./sqlShapeRun";
import { ensureQueryKnobs } from "../Knob/createKnobs";
import { getFallbackNodePosition } from "../client/canvas/fallbackNodePosition";
import { chartQueryResult } from "../Chart/native/source";
import type { VizSession } from "../Chart/native/viz-session";

export async function executeSQLShape(
  editor: Editor,
  data: LocalServerContextType,
  id: TLShapeId,
  sql: string,
  signal: AbortSignal,
  options: {
    createMissingKnobs?: boolean;
    includeSampleRows?: boolean;
    history?: "ignore";
    chartSession?: VizSession;
    sourceRefresh?: boolean;
  } = {}
): Promise<SQLShapeRunResult> {
  signal.throwIfAborted();
  const shape = editor.getShape<SQLTextAreaShape>(id);
  if (!shape || shape.type !== "sql-text-area") throw new Error("The query shape is unavailable.");
  if (shape.props.isRunning) throw new Error("This query is already running.");
  const history = options.sourceRefresh ? "ignore" : options.history;
  const write = (fn: () => void) => editor.run(fn, { history });
  const update = (patch: Pick<TLShapePartial<SQLTextAreaShape>, "props" | "meta">) =>
    write(() => editor.updateShape<SQLTextAreaShape>({ id, type: "sql-text-area", ...patch }));
  if (options.createMissingKnobs !== false) write(() => ensureQueryKnobs(editor, shape, sql));
  clearRestoredRemoteQueryMetadata(id);
  const started = Date.now();
  const plan = walkSQLDag(editor, sql, id);
  if (!plan.ok) throw new Error(plan.error.message);
  const { nextUpstreamShapeIds } = plan.plan;
  if (nextUpstreamShapeIds.includes(id))
    throw new Error("A query cannot read from its own output. Reference an upstream source or query instead.");
  const runnerName = "CLI";
  write(() => setShapeUpstreamConnections(editor, id, nextUpstreamShapeIds as TLShapeId[]));
  update({
    props: { text: sql, isRunning: true, isDirty: false, error: null, queryStartTime: started, runnerName },
  });
  dispatchSQLShapeRunStarted(id, sql);
  const cancelRemote = () => data.cancelRemoteQuery(id, shape.props.name);
  signal.addEventListener("abort", cancelRemote, { once: true });
  const getCurrentRun = () => {
    if (editor.isDisposed) return;
    const current = editor.getShape<SQLTextAreaShape>(id);
    return current?.props.queryStartTime === started ? current : undefined;
  };
  const ensureResultTable = () => {
    const current = getCurrentRun();
    if (
      current?.props.showTable &&
      (!current.props.linkedTableId || !editor.getShape(current.props.linkedTableId as TLShapeId))
    ) {
      const tableId = createShapeId();
      write(() => {
        editor.createShape({
          id: tableId,
          type: "sql-result-table",
          ...getFallbackNodePosition(editor, id, "below"),
          props: { sourceShapeId: id, w: 400, h: 300 },
        });
        editor.updateShape<SQLTextAreaShape>({ id, type: "sql-text-area", props: { linkedTableId: tableId } });
        connectShapes(editor, id, tableId);
      });
    }
  };
  let result: SQLShapeRunResult;
  try {
    signal.throwIfAborted();
    const lastQueryResult = prepareQueryResult(editor, id, sql, plan.plan);
    const viz = options.chartSession;
    const output = await data.runRemoteQuery({
      ...lastQueryResult.execution,
      getChartResult:
        viz && !shape.props.isDirty && !shape.props.error && !lastQueryResult.hasBigQuery
          ? (signal) => chartQueryResult(editor, viz, id, sql, plan.plan, signal)
          : undefined,
      shapeId: id,
      queryName: shape.props.name,
      includeSampleRows: options.includeSampleRows,
      onFirstPage: ensureResultTable,
    });
    signal.throwIfAborted();
    const current = getCurrentRun();
    if (!current) throw new Error("The query was removed or replaced while it was running.");
    if (current.props.text !== sql)
      throw new Error("The query was edited while it was running; run the edited query again.");
    update({
      meta: { ...current.meta, nativeQueryRevision: uniqueId(), lastQueryResult },
      props: {
        outputSchema: output.schema,
        columnStats: null,
        stale: false,
        lastRunStats: {
          ...(output.scan ? { scan: output.scan } : {}),
          executionTime: Date.now() - started,
          rowCount: output.rowCount,
          runnerName,
        },
      },
    });
    ensureResultTable();
    result = { success: true, rowCount: output.rowCount, outputSchema: output.schema, sampleRows: output.sampleRows };
  } catch (error) {
    const message = signal.aborted ? "Query cancelled" : error instanceof Error ? error.message : String(error);
    result = { success: false, error: message };
    const current = getCurrentRun();
    if (current) {
      update({
        props: {
          error: signal.aborted ? null : message,
          isDirty: !options.sourceRefresh || current.props.isDirty || current.props.text !== sql,
        },
      });
    }
  } finally {
    signal.removeEventListener("abort", cancelRemote);
    if (getCurrentRun()) update({ props: { isRunning: false, queryStartTime: null, runnerName: null } });
  }
  dispatchSQLShapeRunFinished(id, result);
  signal.throwIfAborted();
  return result;
}
