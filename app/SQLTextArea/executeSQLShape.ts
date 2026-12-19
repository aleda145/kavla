import { isSQLShape } from "../QueryNode/types.ts";
import { clearRestoredRemoteQueryMetadata, prepareQueryResult } from "./restoreRemoteQueryView";
import { uniqueId, type Editor, type TLShapeId, type TLShapePartial } from "tldraw";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import type { LocalServerContextType } from "../client/localServer/types";
import { pythonInputsChanged, walkSQLDag } from "./walkSQLDag";
import { setShapeUpstreamConnections } from "../util/shapeConnections";
import { dispatchSQLShapeRunStarted, dispatchSQLShapeRunFinished, type SQLShapeRunResult } from "./sqlShapeRun";
import { ensureQueryKnobs } from "../Knob/createKnobs";
import { ensureResultTable } from "../QueryNode/resultShapes";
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
  } = {}
): Promise<SQLShapeRunResult> {
  signal.throwIfAborted();
  const shape = editor.getShape<SQLTextAreaShape>(id);
  if (!shape || !isSQLShape(shape)) throw new Error("The query shape is unavailable.");
  if (shape.props.isRunning) throw new Error("This query is already running.");
  const write = (fn: () => void) => editor.run(fn, { history: options.history });
  const update = (patch: Pick<TLShapePartial<SQLTextAreaShape>, "props" | "meta">) =>
    write(() => editor.updateShape<SQLTextAreaShape>({ id, type: "query-node", ...patch }));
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
      onFirstPage: () => write(() => ensureResultTable(editor, id)),
    });
    signal.throwIfAborted();
    const current = editor.getShape<SQLTextAreaShape>(id);
    if (!isSQLShape(current)) throw new Error("The SQL draft is no longer active.");
    if (current.props.text !== sql)
      throw new Error("The query was edited while it was running; run the edited query again.");
    update({
      meta: { ...current.meta, nativeQueryRevision: uniqueId(), pythonInputIds: [], lastQueryResult },
      props: {
        outputSchema: output.schema,
        columnStats: null,
        stale: pythonInputsChanged(editor, plan.plan.orderedDependencies),
        lastRunStats: { executionTime: Date.now() - started, rowCount: output.rowCount, runnerName },
      },
    });
    write(() => ensureResultTable(editor, id));
    result = { success: true, rowCount: output.rowCount, outputSchema: output.schema, sampleRows: output.sampleRows };
  } catch (error) {
    const message = signal.aborted ? "Query cancelled" : error instanceof Error ? error.message : String(error);
    result = { success: false, error: message };
    if (isSQLShape(editor.getShape(id))) update({ props: { error: signal.aborted ? null : message, isDirty: true } });
  } finally {
    signal.removeEventListener("abort", cancelRemote);
    if (isSQLShape(editor.getShape(id)))
      update({ props: { isRunning: false, queryStartTime: null, runnerName: null } });
  }
  dispatchSQLShapeRunFinished(id, result);
  signal.throwIfAborted();
  return result;
}
