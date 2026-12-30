import {
  HTMLContainer,
  Rectangle2d,
  ShapeUtil,
  TLResizeInfo,
  resizeBox,
  TLShapeId,
  createShapeId,
  uniqueId,
  useToasts,
} from "tldraw";
import { SQLTextAreaMigrations } from "./sql-text-area-migrations";
import { SQLTextAreaProps } from "./sql-text-area-props";
import { SQLTextAreaShape } from "./sql-text-area-types";
import { connectShapes, disconnectShapes, setShapeUpstreamConnections } from "../util/shapeConnections";
import { createLinkedQuery } from "./createLinkedQuery";
import { getFallbackNodePosition } from "../client/canvas/fallbackNodePosition";

import { getUniqueName } from "../util/getUniqueName";
import { useData } from "../client/useLocalServer";
import { useEffect, useState } from "react";
import { backendRequest, validateBackendQuery, withBackendActivity } from "../client/backendCompute";
import { transpileRemoteSQL } from "../client/localServer/runtimeStore";
import { rememberUploadedBlob, type KavlaBlobDescriptor } from "../client/local/localSession";
import type { ColumnMetadata, DataSourceShape } from "../DataSource/data-source-types";
import { calculateDataSourceHeight, calculateDataSourceWidth } from "../DataSource/ingestLocalDataSourceFile";
import { StoreQueryDialog, type StoreDestination } from "./StoreQueryDialog";
import { toValidSqlName } from "../util/sql";
import { ShapeEngineTabs } from "../util/ShapeEngineTabs";
import { InheritedSourceSample } from "../DataSource/InheritedSourceSample";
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
import { SQLTextAreaFooter } from "./SQLTextAreaFooter";
import { SQLTextAreaHeader } from "./SQLTextAreaHeader";
import { clearRestoredRemoteQueryMetadata, prepareQueryResult } from "./restoreRemoteQueryView";
import { buildRemoteSQLFromDag, describeQueryExecution, getMissingSourceMessage, walkSQLDag } from "./walkSQLDag";
import { getAutoExpandedSQLShapeSize } from "./sqlShapeSize";
import { getKnobNames, getSQLKnobs, resolveKnobSQL } from "../Knob/knobSQL";
import { ensureQueryKnobs } from "../Knob/createKnobs";
import { useBizMode } from "../client/canvas/bizMode";
import { SQLQueryEstimate } from "./SQLQueryEstimate";
import { getSelectedAreaSource } from "./selected-area";
import type { ChartShape } from "../Chart/chart-shape-types";
import { chartQueryResult } from "../Chart/native/source";
import { useVisualizationSession } from "../Chart/native/VisualizationProvider";
import type { QueryScan } from "../client/localServer/types";

export class SQLTextAreaUtil extends ShapeUtil<SQLTextAreaShape> {
  private updateSourceName: ((payload: { prevName: string; nextName: string }) => void) | null = null;
  static override type = "sql-text-area" as const;
  static override props = SQLTextAreaProps;
  static override migrations = SQLTextAreaMigrations;

  getDefaultProps(): SQLTextAreaShape["props"] {
    return {
      w: 400,
      h: 300,
      text: "SELECT 1",
      linkedTableId: null,
      error: null,
      isRunning: false,
      query: null,
      name: getUniqueName(this.editor, "query"),
      downstreamShapeIds: null,
      upstreamShapeIds: null,
      stale: false,
      isDirty: false,
      queryStartTime: null,
      showTable: true, // Default to showing the table
      runnerName: null,
      lastRunStats: null,
      outputSchema: null,
      columnStats: null,
      isManuallyResized: false,
    };
  }

  getGeometry(shape: SQLTextAreaShape) {
    return new Rectangle2d({
      width: shape.props.w,
      height: shape.props.h,
      isFilled: true,
    });
  }

  override onBeforeCreate(next: SQLTextAreaShape): SQLTextAreaShape | void {
    if (next.props.isManuallyResized) return;
    const size = getAutoExpandedSQLShapeSize(next.props.text, next.props);
    if (size.w === next.props.w && size.h === next.props.h) return;
    return { ...next, props: { ...next.props, ...size } };
  }

  override onBeforeUpdate(prev: SQLTextAreaShape, next: SQLTextAreaShape): SQLTextAreaShape | void {
    const prevName = prev.props.name;
    const nextName = next.props.name;

    if (prevName !== nextName) {
      if (this.updateSourceName) {
        this.updateSourceName({ prevName, nextName });
      } else {
        console.error("updateSourceName function not initialized");
      }
    }

    if (prev.props.text === next.props.text || next.props.isManuallyResized) return;
    const size = getAutoExpandedSQLShapeSize(next.props.text, next.props);
    if (size.w === next.props.w && size.h === next.props.h) return;
    return { ...next, props: { ...next.props, ...size } };
  }

  component(shape: SQLTextAreaShape) {
    const viz = useVisualizationSession();
    const bizMode = useBizMode(this.editor, shape.id);
    const { addToast } = useToasts();
    const { updateSourceName, runRemoteQuery, cancelRemoteQuery } = useData();
    this.updateSourceName = updateSourceName;
    const [isRemoteRunning, setIsRemoteRunning] = useState(false);
    const [storeOpen, setStoreOpen] = useState(false);

    const handleStore = async (destination: StoreDestination) => {
      const current = this.editor.getShape<SQLTextAreaShape>(shape.id);
      if (!current) throw new Error("The query was deleted.");
      if (current.props.isRunning) throw new Error("Wait for the current query to finish before storing it.");
      ensureQueryKnobs(this.editor, current, current.props.text);
      const dag = walkSQLDag(this.editor, current.props.text);
      if (!dag.ok) throw new Error(dag.error.message);
      if (dag.plan.nextUpstreamShapeIds.includes(shape.id)) throw new Error("A query cannot read from its own output.");
      const { sourceName, sourceType, sourceNativePreview } = dag.plan.executionState;
      const executionEngine = sourceNativePreview ? sourceType || undefined : undefined;
      const sql = buildRemoteSQLFromDag(current.props.text, dag.plan.orderedDependencies, this.editor);
      const result = await withBackendActivity(async () => {
        const response = await backendRequest("/api/session/store", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...destination,
            query: {
              sql: executionEngine && sourceName ? transpileRemoteSQL(sql, sourceName, executionEngine) : sql,
              sourceName,
              executionEngine,
              shapeId: current.id,
              queryName: current.props.name,
            },
          }),
        });
        return (await response.json()) as {
          sourceName: string;
          sourceType: string;
          tableName: string;
          tableRef: string;
          rowCount: number;
          schema: ColumnMetadata[];
          blob?: KavlaBlobDescriptor;
          warning?: string;
        };
      });
      if (result.blob) rememberUploadedBlob(result.blob);
      const newShapeId = createShapeId();
      this.editor.run(() => {
        this.editor.createShape<DataSourceShape>({
          id: newShapeId,
          type: "data-source",
          parentId: current.parentId,
          x: current.x + current.props.w + 80,
          y: current.y,
          props: {
            name: getUniqueName(this.editor, result.tableName),
            filename: result.blob?.fileName ?? result.tableRef,
            sourceName: result.sourceName,
            sourceType: result.sourceType,
            remoteTableRef: result.tableRef,
            metadata: result.schema,
            rowCount: result.rowCount,
            w: calculateDataSourceWidth(result.schema, result.tableRef),
            h: calculateDataSourceHeight(result.schema, result.rowCount),
          },
        });
        if (this.editor.getShape(current.id)) {
          setShapeUpstreamConnections(this.editor, current.id, dag.plan.nextUpstreamShapeIds as TLShapeId[]);
          connectShapes(this.editor, current.id, newShapeId);
        }
      });
      this.editor.select(newShapeId);
      this.editor.zoomToSelection({ animation: { duration: 250 } });
      addToast({
        title: result.warning ? "Stored with a warning" : "Result stored",
        description: result.warning ?? `${result.rowCount.toLocaleString()} rows in ${result.tableRef}`,
        severity: result.warning ? "warning" : "success",
      });
    };

    const ensureResultTable = () => {
      const currentShape = this.editor.getShape<SQLTextAreaShape>(shape.id);
      if (!currentShape) return;

      const tableId = currentShape.props.linkedTableId as TLShapeId;

      if (tableId) {
        const existing = this.editor.getShape(tableId);
        if (existing?.type === "sql-result-table") {
          return; // Already exists, we are good
        }
      }

      const newShapeId = createShapeId();
      this.editor.createShape({
        type: "sql-result-table",
        id: newShapeId,
        ...getFallbackNodePosition(this.editor, currentShape.id, "below"),
        props: {
          sourceShapeId: currentShape.id,
          w: 400,
          h: 300,
        },
      });

      update({
        linkedTableId: newShapeId,
      });

      connectShapes(this.editor, currentShape.id, newShapeId);
    };

    const handleToggleTable = async () => {
      const nextState = !shape.props.showTable;

      update({ showTable: nextState });

      if (nextState) {
        if (shape.props.isDirty) {
          await handleRun();
        } else {
          await ensureResultTable();
        }
      } else {
        const tableId = shape.props.linkedTableId;
        if (tableId) {
          disconnectShapes(this.editor, shape.id, tableId as TLShapeId);
          this.editor.deleteShape(tableId as TLShapeId);
          update({ linkedTableId: null });
        }
      }
    };

    useEffect(() => {
      if (!shape.props.isRunning) {
        setIsRemoteRunning(false);
      }
    }, [shape.props.isRunning]);

    const update = (newProps: Partial<SQLTextAreaShape["props"]>) => {
      this.editor.updateShape({
        id: shape.id,
        type: shape.type,
        props: newProps,
      });
    };

    const { text } = shape.props;
    const area = getSelectedAreaSource(this.editor, text, shape);
    const getOrderedDependencies = (currentText: string) =>
      getOrderedDependenciesForSQL(this.editor, currentText, shape.id);
    const currentPlan = walkSQLDag(this.editor, text, shape.id, { skipBigQueryKnobValues: true });
    const currentDependencies = currentPlan.ok ? currentPlan.plan.orderedDependencies : [];
    const queryExecutionState = describeQueryExecution(currentDependencies);
    const allowBizAnalysis = currentPlan.ok && !hasBigQueryDependency(currentDependencies);
    const showQueryEstimate = !bizMode && queryExecutionState.tabs.some((tab) => tab.type === "bigquery");

    const handleValidate = async (sql: string): Promise<EditorValidationIssue | null> => {
      if (!sql.trim()) return null;
      const knobs = getSQLKnobs(this.editor, sql);
      // Let debounced creation and column inference finish before validating parameters.
      if (
        getKnobNames(sql).some((name) => !knobs.some((knob) => knob.props.name.toUpperCase() === name)) ||
        knobs.some((knob) => knob.props.inferenceStatus === "loading")
      )
        return null;

      try {
        const syntaxIssue = validateDuckDBSyntax(resolveKnobSQL(this.editor, sql));
        if (syntaxIssue) {
          return syntaxIssue;
        }

        const { orderedDependencies } = getOrderedDependencies(sql);
        const execution = describeQueryExecution(orderedDependencies);
        const missingSource = getMissingSourceMessage(orderedDependencies);
        if (missingSource) return issueFromMessage(missingSource);
        // Native remote queries retain syntax-only validation; preparing them can contact a paid source.
        if (execution.sourceNativePreview && execution.sourceType !== "duckdb") return null;
        await validateBackendQuery(buildRemoteSQLFromDag(sql, orderedDependencies, this.editor, shape.id));
        return null;
      } catch (e: unknown) {
        console.error("Validation error", e);
        return issueFromUnknownError(e);
      }
    };

    const runQueryLogic = async (sqlText: string, markRunning: boolean = true) => {
      if (this.editor.getShape<SQLTextAreaShape>(shape.id)?.props.isRunning) {
        return { success: false, error: "Query is already running." };
      }
      const startTime = Date.now();
      clearRestoredRemoteQueryMetadata(shape.id);
      ensureQueryKnobs(this.editor, shape, sqlText);

      const dagWalk = walkSQLDag(this.editor, sqlText, shape.id);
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
        this.editor,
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
        const lastQueryResult = prepareQueryResult(this.editor, shape.id, sqlText, dagWalk.plan);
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
                ? (signal) => chartQueryResult(this.editor, viz, shape.id, sqlText, dagWalk.plan, signal)
                : undefined,
            shapeId: shape.id,
            queryName: shape.props.name,
            onFirstPage: () => {
              if (this.editor.getShape<SQLTextAreaShape>(shape.id)?.props.showTable) ensureResultTable();
            },
          });
          rowCount = result.rowCount;
          scan = result.scan;
          schema = result.schema;
          sampleRows = result.sampleRows;
        }

        const executionTime = Date.now() - startTime;
        const completedShape = this.editor.getShape<SQLTextAreaShape>(shape.id);
        if (completedShape)
          this.editor.updateShape({
            id: shape.id,
            type: "sql-text-area",
            meta: { ...completedShape.meta, nativeQueryRevision: uniqueId(), lastQueryResult },
            props: {
              isRunning: false,
              queryStartTime: null,
              runnerName: null,
              outputSchema: schema,
              stale: false,
              columnStats: null,
              lastRunStats: { ...(scan ? { scan } : {}), executionTime, rowCount, runnerName },
            },
          });
        const latestShape = this.editor.getShape<SQLTextAreaShape>(shape.id);
        if (latestShape?.props.showTable) {
          await ensureResultTable();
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
      if (!this.editor.getShape<SQLTextAreaShape>(shape.id)?.props.isRunning) return;
      cancelRemoteQuery(shape.id, shape.props.name);
    };

    const handleChainQuery = () => {
      createLinkedQuery(this.editor, shape.id, { text: `SELECT\n  *\nFROM\n  ${shape.props.name}` });
    };

    const handleCreateChart = async () => {
      if (shape.props.isDirty) {
        await handleRun();
      }
      const newShapeId = createShapeId();
      this.editor.createShape({
        type: "chart-shape",
        id: newShapeId,
        ...getFallbackNodePosition(this.editor, shape.id, "above", 400),
        props: {
          sourceShapeId: shape.id,
          chartType: "scatter",
          x: null,
          y: null,
          color: null,
          yAxisScale: "default",
          isStacked: false,
          limit: null,
          w: 600,
          h: 400,
        },
      });
      connectShapes(this.editor, shape.id, newShapeId);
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

    const hasFooter = Boolean(
      (shape.props.isRunning && shape.props.queryStartTime) ||
      shape.props.error ||
      shape.props.lastRunStats ||
      showQueryEstimate
    );

    return (
      <HTMLContainer
        id={shape.id}
        style={{
          display: "flex",
          flexDirection: "column",
          pointerEvents: "all",
          position: "relative",
          padding: 0,
          width: shape.props.w,
          height: shape.props.h,
          boxSizing: "border-box",
          overflow: "visible", // Allow tooltips to spill out
          fontFamily: "Inter, sans-serif",
        }}
      >
        {storeOpen && (
          <StoreQueryDialog
            defaultTableName={toValidSqlName(`${shape.props.name}_stored`)}
            onClose={() => setStoreOpen(false)}
            onStore={handleStore}
          />
        )}
        <ShapeEngineTabs tabs={queryExecutionState.tabs} style={{ position: "absolute", top: -46, left: 0, right: 0 }}>
          <InheritedSourceSample editor={this.editor} shapeId={shape.id} />
        </ShapeEngineTabs>
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            flex: 1,
            minHeight: 0,
            borderRadius: 12,
            backgroundColor: "#fff",
            boxSizing: "border-box",
            overflow: "hidden",
            padding: 4,
            position: "relative",
            zIndex: 1,
          }}
        >
          <SQLTextAreaHeader
            editor={this.editor}
            shape={shape}
            onNameChange={(name) =>
              this.editor.updateShape({
                id: shape.id,
                type: shape.type,
                props: { name },
              })
            }
          />

          {area && !area.chart && (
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
                  connectShapes(this.editor, chartId, shape.id);
                  this.editor.select(chartId);
                  this.editor.zoomToSelection({ animation: { duration: 200 } });
                }}
              >
                <option value="" disabled>
                  Choose source chart
                </option>
                {this.editor
                  .getCurrentPageShapes()
                  .filter(
                    (node): node is ChartShape =>
                      node.type === "chart-shape" && (node as ChartShape).props.sourceShapeId !== shape.id
                  )
                  .map((chart) => {
                    const source = chart.props.sourceShapeId
                      ? this.editor.getShape<SQLTextAreaShape>(chart.props.sourceShapeId as TLShapeId)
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
          )}
          <SQLTextAreaBody
            bizMode={bizMode}
            allowBizAnalysis={allowBizAnalysis}
            hasFooter={hasFooter}
            isRemoteRunning={isRemoteRunning || shape.props.isRunning}
            shape={shape}
            text={text}
            onCancel={handleCancel}
            onChainQuery={handleChainQuery}
            onCreateChart={handleCreateChart}
            onFormat={handleFormat}
            onRun={handleRun}
            onStore={() => setStoreOpen(true)}
            onTextChange={(value) => update({ text: value, isDirty: true })}
            onToggleTable={handleToggleTable}
            validator={handleValidate}
          />
          <SQLTextAreaFooter
            shape={shape}
            estimate={showQueryEstimate ? <SQLQueryEstimate editor={this.editor} shape={shape} /> : undefined}
          />
          <div
            style={{
              position: "absolute",
              inset: 0,
              border: "4px solid #000",
              borderRadius: 12,
              boxSizing: "border-box",
              pointerEvents: "none",
              zIndex: 10,
            }}
          />
        </div>
      </HTMLContainer>
    );
  }

  indicator(shape: SQLTextAreaShape) {
    return <rect width={shape.props.w} height={shape.props.h} rx={12} ry={12} />;
  }

  override onResize(shape: SQLTextAreaShape, info: TLResizeInfo<SQLTextAreaShape>) {
    const resized = resizeBox(shape, info);
    return {
      ...resized,
      props: {
        ...resized.props,
        isManuallyResized: true,
      },
    };
  }
}
