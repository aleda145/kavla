import { track, useEditor, type TLShapeId, uniqueId, useToasts } from "tldraw";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import { connectShapes, setShapeUpstreamConnections } from "../util/shapeConnections";
import { ensureResultTable } from "../QueryNode/resultShapes";
import { QueryFrame } from "../QueryNode/QueryFrame";
import { refreshPythonInputs } from "../Python/execution";
import { isPythonShape, isSQLShape } from "../QueryNode/types";
import { useData } from "../client/useLocalServer";
import { useEffect, useRef, useState } from "react";
import { validateBackendQuery } from "../client/backendCompute";
import {
  type EditorValidationIssue,
  issueFromMessage,
  issueFromUnknownError,
  validateDuckDBSyntax,
} from "./editor-validation";
import { format } from "sql-formatter";
import { getOrderedDependenciesForSQL, hasBigQueryDependency } from "./sqlDependencies";
import {
  RUN_SQL_SHAPE_REQUEST_EVENT,
  dispatchSQLShapeRunFinished,
  dispatchSQLShapeRunStarted,
  type RunSQLShapeRequestDetail,
} from "./sqlShapeRun";
import { SQLTextAreaBody } from "./SQLTextAreaBody";
import { clearRestoredRemoteQueryMetadata, prepareQueryResult } from "./restoreRemoteQueryView";
import {
  buildRemoteSQLFromDag,
  describeQueryExecution,
  getMissingSourceMessage,
  pythonInputsChanged,
  walkSQLDag,
} from "./walkSQLDag";

import { getKnobNames, getSQLKnobs, resolveKnobSQL } from "../Knob/knobSQL";
import { ensureQueryKnobs } from "../Knob/createKnobs";
import { useBizMode } from "../client/canvas/bizMode";
import { SQLQueryEstimate } from "./SQLQueryEstimate";
import { getSelectedAreaSource } from "./selected-area";
import type { ChartShape } from "../Chart/chart-shape-types";
import { chartQueryResult } from "../Chart/native/source";
import { useVisualizationSession } from "../Chart/native/VisualizationProvider";
import type { QueryScan } from "../client/localServer/types";

export const SQLQuery = track(function SQLQuery({ shape }: { shape: SQLTextAreaShape }) {
  const editor = useEditor();
  const viz = useVisualizationSession();
  const bizMode = useBizMode(editor, shape.id);
  const { addToast } = useToasts();
  const { runRemoteQuery, cancelRemoteQuery } = useData();
  const preparingInputs = useRef<AbortController | null>(null);
  const [isRemoteRunning, setIsRemoteRunning] = useState(false);

  useEffect(() => {
    if (!shape.props.isRunning) {
      setIsRemoteRunning(false);
    }
  }, [shape.props.isRunning]);

  const update = (newProps: Partial<SQLTextAreaShape["props"]>) => {
    if (!isSQLShape(editor.getShape(shape.id))) return;
    editor.updateShape({
      id: shape.id,
      type: shape.type,
      props: newProps,
    });
  };

  const { text } = shape.props;
  const area = getSelectedAreaSource(editor, text, shape);
  const getOrderedDependencies = (currentText: string) => getOrderedDependenciesForSQL(editor, currentText, shape.id);
  const currentPlan = walkSQLDag(editor, text, shape.id, { skipBigQueryKnobValues: true });
  const currentDependencies = currentPlan.ok ? currentPlan.plan.orderedDependencies : [];
  const queryExecutionState = describeQueryExecution(currentDependencies);
  const allowBizAnalysis = currentPlan.ok && !hasBigQueryDependency(currentDependencies);
  const showQueryEstimate = !bizMode && queryExecutionState.tabs.some((tab) => tab.type === "bigquery");

  const handleValidate = async (sql: string): Promise<EditorValidationIssue | null> => {
    if (!sql.trim()) return null;
    const knobs = getSQLKnobs(editor, sql);
    // Let debounced creation and column inference finish before validating parameters.
    if (
      getKnobNames(sql).some((name) => !knobs.some((knob) => knob.props.name.toUpperCase() === name)) ||
      knobs.some((knob) => knob.props.inferenceStatus === "loading")
    )
      return null;

    try {
      const syntaxIssue = validateDuckDBSyntax(resolveKnobSQL(editor, sql));
      if (syntaxIssue) {
        return syntaxIssue;
      }

      const { orderedDependencies } = getOrderedDependencies(sql);
      const execution = describeQueryExecution(orderedDependencies);
      // A run can refresh the input. Validation must never execute user code.
      if (
        orderedDependencies.some(
          (input) =>
            isPythonShape(input) &&
            (input.props.isRunning || input.props.isDirty || input.props.stale || !input.meta.nativeQueryRevision)
        )
      )
        return null;
      const missingSource = getMissingSourceMessage(orderedDependencies);
      if (missingSource) return issueFromMessage(missingSource);
      // Native remote queries retain syntax-only validation; preparing them can contact a paid source.
      if (execution.sourceNativePreview && execution.sourceType !== "duckdb") return null;
      await validateBackendQuery(buildRemoteSQLFromDag(sql, orderedDependencies, editor, shape.id));
      return null;
    } catch (e: unknown) {
      console.error("Validation error", e);
      return issueFromUnknownError(e);
    }
  };

  const runQueryLogic = async (sqlText: string, markRunning: boolean = true) => {
    const current = editor.getShape(shape.id);
    if (!isSQLShape(current)) return { success: false, error: "The SQL draft is no longer active." };
    if (current.props.isRunning) {
      return { success: false, error: "Query is already running." };
    }
    const startTime = Date.now();
    clearRestoredRemoteQueryMetadata(shape.id);
    ensureQueryKnobs(editor, shape, sqlText);

    const inputs = getOrderedDependencies(sqlText).orderedDependencies;
    if (inputs.some(isPythonShape)) {
      const controller = new AbortController();
      preparingInputs.current = controller;
      update({ isRunning: true, queryStartTime: startTime, runnerName: "Preparing inputs", error: null });
      try {
        await refreshPythonInputs(editor, inputs, controller.signal);
        const latest = editor.getShape(shape.id);
        if (!isSQLShape(latest) || latest.props.text !== sqlText)
          throw new Error("The query changed while preparing inputs. Run it again.");
      } catch (error) {
        const message = controller.signal.aborted
          ? "Query cancelled"
          : error instanceof Error
            ? error.message
            : String(error);
        update({ error: controller.signal.aborted ? null : message, isDirty: true });
        return { success: false, error: message };
      } finally {
        preparingInputs.current = null;
        update({ isRunning: false, queryStartTime: null, runnerName: null });
      }
    }
    const dagWalk = walkSQLDag(editor, sqlText, shape.id);
    if (!dagWalk.ok) {
      update({ error: dagWalk.error.message, isDirty: true });
      addToast({
        title: dagWalk.error.title,
        description: dagWalk.error.message,
        severity: "error",
      });
      return { success: false, error: dagWalk.error.message };
    }
    const { nextUpstreamShapeIds } = dagWalk.plan;
    if (nextUpstreamShapeIds.includes(shape.id)) {
      const error = "A query cannot read from its own output.";
      update({ error, isDirty: true });
      return { success: false, error };
    }
    const runnerName = "CLI";
    setShapeUpstreamConnections(
      editor,
      shape.id,
      nextUpstreamShapeIds.map((shapeId) => shapeId as TLShapeId)
    );

    if (markRunning) {
      update({
        isRunning: true,
        error: null,
        isDirty: false,
        queryStartTime: startTime,
        runnerName,
      });
    }

    try {
      const lastQueryResult = prepareQueryResult(editor, shape.id, sqlText, dagWalk.plan);
      let rowCount: number;
      let scan: QueryScan | undefined;
      let schema: { name: string; type: string }[];
      let sampleRows: Record<string, unknown>[] = [];
      setIsRemoteRunning(true);

      {
        const result = await runRemoteQuery({
          ...lastQueryResult.execution,
          getChartResult:
            area && !lastQueryResult.hasBigQuery
              ? (signal) => chartQueryResult(editor, viz, shape.id, sqlText, dagWalk.plan, signal)
              : undefined,
          shapeId: shape.id,
          queryName: shape.props.name,
          onFirstPage: () => {
            if (editor.getShape<SQLTextAreaShape>(shape.id)?.props.showTable) ensureResultTable(editor, shape.id);
          },
        });
        rowCount = result.rowCount;
        scan = result.scan;
        schema = result.schema;
        sampleRows = result.sampleRows;
      }

      const executionTime = Date.now() - startTime;
      const completedShape = editor.getShape<SQLTextAreaShape>(shape.id);
      if (isSQLShape(completedShape))
        editor.updateShape({
          id: shape.id,
          type: "query-node",
          meta: { ...completedShape.meta, nativeQueryRevision: uniqueId(), pythonInputIds: [], lastQueryResult },
          props: {
            isRunning: false,
            queryStartTime: null,
            runnerName: null,
            outputSchema: schema,
            stale: pythonInputsChanged(editor, dagWalk.plan.orderedDependencies),
            columnStats: null,
            lastRunStats: { ...(scan ? { scan } : {}), executionTime, rowCount, runnerName },
          },
        });
      const latestShape = editor.getShape<SQLTextAreaShape>(shape.id);
      if (isSQLShape(latestShape) && latestShape.props.showTable) {
        ensureResultTable(editor, shape.id);
      }

      return { success: true, rowCount, outputSchema: schema, sampleRows };
    } catch (e: any) {
      console.error(e);
      if (e?.name === "AbortError" || e?.message === "Query cancelled") {
        update({ isRunning: false, isDirty: true, error: null, queryStartTime: null, runnerName: null });
        return { success: false, error: "Query cancelled" };
      } else {
        const errorMessage = e.message ?? "Unknown error";
        update({ isRunning: false, isDirty: true, error: errorMessage, queryStartTime: null, runnerName: null });
        return { success: false, error: errorMessage };
      }
    } finally {
      setIsRemoteRunning(false);
    }
  };
  const handleRun = async (options?: { sqlText?: string; formatBeforeRun?: boolean }) => {
    const nextSql = typeof options?.sqlText === "string" ? options.sqlText : text;
    const shouldFormatBeforeRun = options?.formatBeforeRun ?? typeof options?.sqlText !== "string";
    dispatchSQLShapeRunStarted(shape.id, nextSql);

    try {
      const result = shouldFormatBeforeRun
        ? await runQueryLogic(handleFormat(nextSql) || nextSql)
        : await runQueryLogic(nextSql);
      dispatchSQLShapeRunFinished(shape.id, result);
      return result;
    } catch (error) {
      dispatchSQLShapeRunFinished(shape.id, {
        success: false,
        error: error instanceof Error ? error.message : "Query failed.",
      });
      throw error;
    }
  };

  const handleCancel = () => {
    if (!editor.getShape<SQLTextAreaShape>(shape.id)?.props.isRunning) return;
    preparingInputs.current?.abort();
    cancelRemoteQuery(shape.id, shape.props.name);
  };

  const handleFormat = (overrideText?: string) => {
    try {
      let formattedSql = "";
      if (typeof overrideText === "string") {
        formattedSql = overrideText;
      } else {
        const messySql = shape.props.text;
        formattedSql = format(messySql, {
          language: "duckdb", // Always specify a dialect for best results
          paramTypes: { custom: [{ regex: "\\{[A-Za-z_][A-Za-z0-9_]*\\}" }] },
          keywordCase: "upper", // Forces "SELECT", "FROM"
          tabWidth: 2, // Indentation size
        });
      }
      update({ text: formattedSql });
      return formattedSql;
    } catch (e) {
      console.error("Formatting failed", e);
      addToast({ title: "Formatting Failed", description: "Could not format SQL.", severity: "error" });
      return null;
    }
  };

  useEffect(() => {
    const handleProgrammaticRun = (event: Event) => {
      const customEvent = event as CustomEvent<RunSQLShapeRequestDetail>;
      if (customEvent.detail.shapeId !== shape.id) {
        return;
      }

      if (shape.props.isRunning) {
        customEvent.detail.resolve({
          success: false,
          error: "Query is already running.",
        });
        return;
      }

      void handleRun({
        sqlText: customEvent.detail.sqlText ?? shape.props.text,
        formatBeforeRun: true,
      }).then((result) => {
        customEvent.detail.resolve(result);
      });
    };

    window.addEventListener(RUN_SQL_SHAPE_REQUEST_EVENT, handleProgrammaticRun as EventListener);
    return () => {
      window.removeEventListener(RUN_SQL_SHAPE_REQUEST_EVENT, handleProgrammaticRun as EventListener);
    };
  }, [handleRun, shape.id, shape.props.isRunning, shape.props.text]);

  return (
    <QueryFrame
      shape={shape}
      isRemoteRunning={isRemoteRunning || shape.props.isRunning}
      onRun={handleRun}
      onCancel={handleCancel}
      estimate={showQueryEstimate ? <SQLQueryEstimate editor={editor} shape={shape} /> : undefined}
      engines={queryExecutionState.tabs}
      beforeEditor={
        area &&
        !area.chart && (
          <label
            className="flex items-center gap-2 bg-pink-100 px-2 py-1 text-xs font-bold"
            onPointerDown={(event) => event.stopPropagation()}
          >
            {area.relations.join(", ")}
            <select
              aria-label={`Source chart for ${area.relations.join(", ")}`}
              value=""
              className="min-w-0 flex-1 rounded border-2 border-black bg-white"
              onChange={(event) => {
                const chartId = event.target.value as TLShapeId;
                connectShapes(editor, chartId, shape.id);
                editor.select(chartId);
                editor.zoomToSelection({ animation: { duration: 200 } });
              }}
            >
              <option value="" disabled>
                Choose source chart
              </option>
              {editor
                .getCurrentPageShapes()
                .filter(
                  (node): node is ChartShape =>
                    node.type === "chart-shape" && (node as ChartShape).props.sourceShapeId !== shape.id
                )
                .map((chart) => {
                  const source = chart.props.sourceShapeId
                    ? editor.getShape<SQLTextAreaShape>(chart.props.sourceShapeId as TLShapeId)
                    : undefined;
                  return (
                    <option key={chart.id} value={chart.id}>
                      {source?.props.name ?? chart.props.name} · {chart.props.chartType} ({chart.props.x},{" "}
                      {chart.props.y})
                    </option>
                  );
                })}
            </select>
          </label>
        )
      }
    >
      <SQLTextAreaBody
        bizMode={bizMode}
        allowBizAnalysis={allowBizAnalysis}
        shape={shape}
        text={text}
        onFormat={handleFormat}
        onRun={handleRun}
        onTextChange={(value) => update({ text: value, isDirty: true })}
        validator={handleValidate}
      />
    </QueryFrame>
  );
});
