import { isPythonShape, isSQLShape, resultLanguage, type QueryNodeShape } from "../QueryNode/types.ts";
import { backendRevision } from "../client/backendCompute";
import type { Editor } from "tldraw";
import type { LocalServerContextType } from "../client/localServer/types";
import { MissingQueryResultError } from "../client/localServer/types";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import { getRemoteSourceMetadata } from "../DataSource/remote-source-metadata";
import { buildRemoteSQLFromDag, walkSQLDag, type SQLDagExecutionPlan } from "./walkSQLDag";
import { hasBigQueryDependency, type SQLDependencyShape } from "./sqlDependencies";

export interface RestoredRemoteQueryMetadata {
  rowCount: number;
  schema: { name: string; type: string }[];
  sampleRows: Record<string, unknown>[];
}

const pendingRestorations = new Map<string, Promise<RestoredRemoteQueryMetadata>>();
const restoredMetadata = new Map<string, RestoredRemoteQueryMetadata>();
const bigQueryRestoreMessage =
  "This BigQuery result is not loaded. Kavla does not rerun BigQuery queries automatically because they may incur costs. Run the query manually to load it.";

export function supportsChartSelections(sql: string, dependencies: SQLDependencyShape[]) {
  // Generated selection queries wrap the source in DuckDB SQL.
  return (
    !/\b(?:bigquery_query|postgres_query)\s*\(/i.test(sql) &&
    !dependencies.some(
      (d) =>
        d.type === "data-source" &&
        !["duckdb", "csv", "parquet", "directory"].includes(getRemoteSourceMetadata(d)?.sourceType ?? "")
    )
  );
}

export function prepareQueryResult(
  editor: Editor,
  queryId: SQLTextAreaShape["id"],
  text: string,
  plan: SQLDagExecutionPlan
) {
  const { executionState, orderedDependencies } = plan;
  const sql = buildRemoteSQLFromDag(text, orderedDependencies, editor, queryId);
  const pythonInputIds = orderedDependencies.filter((d) => isPythonShape(d)).map((d) => d.id);
  return {
    execution: {
      sql,
      ...(executionState.sourceName ? { sourceName: executionState.sourceName } : {}),
      sourceType: executionState.sourceType,
      sourceNative: executionState.sourceNativePreview,
    },
    hasBigQuery: hasBigQueryDependency(orderedDependencies) || /\bbigquery_query\s*\(/i.test(sql),
    selectable: supportsChartSelections(sql, orderedDependencies),
    ...(pythonInputIds.length ? { pythonInputIds } : {}),
  };
}

function savedQueryResult(editor: Editor, query: SQLTextAreaShape) {
  const saved = query.meta.lastQueryResult;
  if (saved && typeof saved === "object" && "execution" in saved) {
    if (Array.isArray(saved.pythonInputIds) && saved.pythonInputIds.length)
      throw new MissingQueryResultError("Run the upstream Python nodes and then this query to reload its result.");
    const execution = saved.execution;
    if (!execution || typeof execution !== "object" || !("sql" in execution) || typeof execution.sql !== "string")
      throw new MissingQueryResultError();
    return {
      execution: {
        sql: execution.sql,
        sourceName: typeof execution.sourceName === "string" ? execution.sourceName : undefined,
        sourceType: typeof execution.sourceType === "string" ? execution.sourceType : null,
        sourceNative: execution.sourceNative === true,
      },
      hasBigQuery: saved.hasBigQuery === true || /\bbigquery_query\s*\(/i.test(execution.sql),
    };
  }
  if (query.props.isDirty) {
    throw new MissingQueryResultError(
      "The saved result is unavailable and this query has edits. Run the query to load a result."
    );
  }
  const dag = walkSQLDag(editor, query.props.text, query.id, { skipBigQueryKnobValues: true });
  if (!dag.ok) throw new Error(dag.error.message);
  if (hasBigQueryDependency(dag.plan.orderedDependencies)) throw new MissingQueryResultError(bigQueryRestoreMessage);
  if (dag.plan.orderedDependencies.some((d) => isSQLShape(d) && d.props.isDirty)) {
    throw new MissingQueryResultError(
      "The saved result is unavailable and its upstream SQL has edits. Run the query to load a result."
    );
  }
  return prepareQueryResult(editor, query.id, query.props.text, dag.plan);
}

export function getRestoredRemoteQueryMetadata(shapeId: string): RestoredRemoteQueryMetadata | null {
  return restoredMetadata.get(shapeId) ?? null;
}

export function clearRestoredRemoteQueryMetadata(shapeId: string): void {
  restoredMetadata.delete(shapeId);
}

export function restoreRemoteQueryView(
  editor: Editor,
  queryShape: QueryNodeShape,
  runRemoteQuery: LocalServerContextType["runRemoteQuery"]
): Promise<RestoredRemoteQueryMetadata> {
  const pending = pendingRestorations.get(queryShape.id);
  if (pending) return pending;

  const revision = backendRevision.get();
  const operation = (async () => {
    const currentShape = editor.getShape<QueryNodeShape>(queryShape.id);
    if (!currentShape) {
      throw new Error("The query for this result no longer exists.");
    }
    if (resultLanguage(currentShape) === "python")
      throw new MissingQueryResultError(
        isPythonShape(currentShape)
          ? `Run Python node "${currentShape.props.name}" to load this result.`
          : "The previous Python result is unavailable. Switch back to Python and run it, or run the SQL draft."
      );
    if (
      !isSQLShape(currentShape) ||
      !currentShape.props.lastRunStats ||
      currentShape.props.isRunning ||
      currentShape.props.error
    )
      throw new MissingQueryResultError();
    const { hasBigQuery, execution } = savedQueryResult(editor, currentShape);
    if (hasBigQuery) throw new MissingQueryResultError(bigQueryRestoreMessage);
    const result = await runRemoteQuery({
      ...execution,
      shapeId: currentShape.id,
      queryName: currentShape.props.name,
      restore: true,
    });
    if (backendRevision.get() !== revision)
      throw new MissingQueryResultError("The backend session changed. Reload this result.");
    restoredMetadata.set(currentShape.id, result);
    return result;
  })();

  pendingRestorations.set(queryShape.id, operation);
  const clearPending = () => {
    if (pendingRestorations.get(queryShape.id) === operation) {
      pendingRestorations.delete(queryShape.id);
    }
  };
  void operation.then(clearPending, clearPending);
  return operation;
}

export function clearRestoredQueryResults(): void {
  pendingRestorations.clear();
  restoredMetadata.clear();
}

if (typeof window !== "undefined") window.addEventListener("kavla:backend-reset", clearRestoredQueryResults);
