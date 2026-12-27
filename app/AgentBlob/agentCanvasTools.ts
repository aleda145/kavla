import type { AgentRun, AgentToolEnvironment } from "../client/localServer/agentRuns";
import { executeSQLShape } from "../SQLTextArea/executeSQLShape";
import { getOrderedDependenciesForSQL } from "../SQLTextArea/sqlDependencies";
import type { LensShape } from "../Lens/lens-shape-types";
import type { SummaryShape, SummaryArtifact, SummarySection } from "../Summary/summary-shape-types";
import { runLensTool } from "./agentLensTools";
import { describeAgentKnob, runAgentKnobTool } from "./agentKnobTools";
import type { KnobShape } from "../Knob/knob-types";
import { getSQLKnobs } from "../Knob/knobSQL";
import { computeAgentProfiles, getAgentDataPreview, resolveAgentDataShape } from "./agentDataTools";
import {
  createShapeId,
  toRichText,
  renderPlaintextFromRichText,
  type TLNoteShape,
  type Editor,
  type TLShape,
  type TLShapeId,
} from "tldraw";
import { format } from "sql-formatter";
import { createBarQuery } from "../Chart/native/create-bar-query";
import { barAggregations, type ChartShape } from "../Chart/chart-shape-types";
import type { DataSourceShape } from "../DataSource/data-source-types";
import { type SQLShapeRunResult } from "../SQLTextArea/sqlShapeRun";
import type { SQLTextAreaShape } from "../SQLTextArea/sql-text-area-types";
import { getAutoExpandedSQLShapeSize } from "../SQLTextArea/sqlShapeSize";
import type { SQLResultTableShape } from "../SQLResultArea/sql-result-table-types";
import { connectShapes, disconnectShapes } from "../util/shapeConnections";
import { getUniqueName } from "../util/getUniqueName";
import { getFallbackNodePosition } from "../client/canvas/fallbackNodePosition";
import { getAgentContextShapeIds } from "./agent-chat-store";
import { getCanvasBadges, isContextShape } from "./agent-shape-references";
import { getAgentLayout, agentPlacementMeta, getAgentPlacement, getAgentShapeBounds } from "./agentLayout";

const SAMPLE_ROW_LIMIT = 20;
const MAX_TEXT_LENGTH = 500;
const MAX_RESULT_JSON_LENGTH = 64 * 1024;

type ToolArguments = Record<string, unknown>;
type ToolResult = Record<string, unknown>;

function requiredString(args: ToolArguments, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${key} is required.`);
  }
  return value.trim();
}

function optionalString(args: ToolArguments, key: string): string | null {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function getShapeOrThrow(editor: Editor, shapeId: string): TLShape {
  const shape = editor.getShape(shapeId as TLShapeId);
  if (!shape) throw new Error(`Canvas shape ${shapeId} does not exist.`);
  return shape;
}

const getDataShapeOrThrow = resolveAgentDataShape;

function formatAgentSQL(sql: string): string {
  try {
    return format(sql, {
      language: "duckdb",
      keywordCase: "upper",
      tabWidth: 2,
    });
  } catch {
    return sql;
  }
}

function sanitizeValue(value: unknown, depth = 0, key = ""): unknown {
  if (depth > 10) return "[nested value omitted]";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") {
    const limit = key === "sql" || key === "code" ? 24000 : 1000;
    return value.length > limit ? `${value.slice(0, limit)}…` : value;
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return "[binary value omitted]";
  if (Array.isArray(value)) {
    const limit =
      key === "sampleRows" || key === "topValues" ? 5 : key === "shapes" ? 50 : key === "canvasLayout" ? 200 : 100;
    return value.slice(0, limit).map((item) => sanitizeValue(item, depth + 1, key));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 80)
        .map(([key, item]) => [key, sanitizeValue(item, depth + 1, key)])
    );
  }
  return value;
}

function boundedResult(value: ToolResult): ToolResult {
  const sanitized = sanitizeValue(value) as ToolResult;
  const serialized = JSON.stringify(sanitized);
  if (serialized.length <= MAX_RESULT_JSON_LENGTH) return sanitized;
  return {
    truncated: true,
    message: "The tool result was larger than the 64 KiB agent context limit.",
    preview: serialized.slice(0, MAX_RESULT_JSON_LENGTH),
  };
}

function compactColumnStats(stats: Record<string, unknown> | null | undefined) {
  if (!stats) return null;
  return Object.fromEntries(
    Object.entries(stats)
      .slice(0, 40)
      .map(([column, rawStats]) => {
        if (!rawStats || typeof rawStats !== "object") return [column, rawStats];
        const value = rawStats as Record<string, unknown>;
        return [
          column,
          sanitizeValue({
            type: value.type,
            min: value.min,
            max: value.max,
            nullCount: value.nullCount,
            nullPercentage: value.nullPercentage,
            distinctCount: value.distinctCount,
            topValues: Array.isArray(value.topValues) ? value.topValues.slice(0, 5) : undefined,
            error: value.error,
          }),
        ];
      })
  );
}

function describeShape(editor: Editor, shape: TLShape): Record<string, unknown> | null {
  if (shape.type === "knob") return describeAgentKnob(shape as KnobShape);
  if (shape.type === "data-source") {
    const source = shape as DataSourceShape;
    return {
      id: source.id,
      type: "source",
      name: source.props.name,
      sourceType: source.props.sourceType,
      fileName: source.props.filename,
      rowCount: source.props.rowCount,
      schema: source.props.metadata,
      columnStats: compactColumnStats(source.props.columnStats),
      error: source.props.error,
    };
  }
  if (shape.type === "sql-text-area") {
    const query = shape as SQLTextAreaShape;
    return {
      id: query.id,
      type: "query",
      name: query.props.name,
      sql: query.props.text,
      rowCount: query.props.lastRunStats?.rowCount ?? null,
      schema: query.props.outputSchema,
      columnStats: compactColumnStats(query.props.columnStats),
      upstreamShapeIds: query.props.upstreamShapeIds,
      linkedTableId: query.props.linkedTableId,
      showTable: query.props.showTable,
      error: query.props.error,
      isRunning: query.props.isRunning,
      stale: query.props.stale,
      isDirty: query.props.isDirty,
    };
  }
  if (shape.type === "chart-shape") {
    const chart = shape as ChartShape;
    return {
      id: chart.id,
      type: "chart",
      name: chart.props.name,
      sourceShapeId: chart.props.sourceShapeId,
      chartType: chart.props.chartType,
      x: chart.props.x,
      y: chart.props.y,
      color: chart.props.color,
      yAxisScale: chart.props.yAxisScale,
      isStacked: chart.props.isStacked,
      barAggregation: chart.props.barAggregation,
      limit: chart.props.limit,
    };
  }
  if (shape.type === "sql-result-table") {
    const result = shape as SQLResultTableShape;
    return { id: result.id, type: "result", sourceShapeId: result.props.sourceShapeId };
  }
  if (shape.type === "note") {
    return {
      id: shape.id,
      type: "note",
      text: renderPlaintextFromRichText(editor, (shape as TLNoteShape).props.richText),
    };
  }
  if (shape.type === "lens-shape") {
    const lens = shape as LensShape;
    return {
      id: lens.id,
      type: "lens",
      name: lens.props.name,
      sourceShapeId: lens.props.sourceShapeId,
      prompt: lens.props.prompt,
      dataSql: lens.props.dataSql,
      description: lens.props.description,
      error: lens.props.error,
      generationStatus: lens.props.generationStatus,
    };
  }
  if (shape.type === "summary-shape") {
    const summary = shape as SummaryShape;
    return {
      id: summary.id,
      type: "summary",
      name: summary.props.name,
      question: summary.props.question,
      answer: summary.props.answer,
      sections: summary.props.sections,
      artifacts: summary.props.artifacts,
    };
  }
  return null;
}

export function buildPromptCanvasContext(editor: Editor, explicitShapeIds?: string[]): Record<string, unknown> {
  const selectedShapeIds = editor.getSelectedShapeIds().map(String);
  const contextShapeIds = explicitShapeIds?.length
    ? explicitShapeIds.map((id) => id as TLShapeId)
    : getAgentContextShapeIds(editor);
  const includedIds = new Set(contextShapeIds);
  for (const id of includedIds) {
    if (includedIds.size >= 50) break;
    const shape = editor.getShape(id);
    if (!shape) continue;
    if ("sourceShapeId" in shape.props && typeof shape.props.sourceShapeId === "string")
      includedIds.add(shape.props.sourceShapeId as TLShapeId);
    if (shape.type === "sql-text-area") {
      for (const knob of getSQLKnobs(editor, (shape as SQLTextAreaShape).props.text)) includedIds.add(knob.id);
      for (const dep of getOrderedDependenciesForSQL(editor, (shape as SQLTextAreaShape).props.text, shape.id)
        .orderedDependencies)
        includedIds.add(dep.id);
    }
    if (shape.type === "knob") {
      for (const queryId of (shape as KnobShape).props.downstreamShapeIds ?? []) includedIds.add(queryId as TLShapeId);
    }
  }
  return {
    selectedShapeIds,
    shapes: Array.from(includedIds)
      .map((id) => editor.getShape(id))
      .filter((shape): shape is TLShape => Boolean(shape))
      .map((shape) => {
        const description = describeShape(editor, shape);
        return description
          ? { ...description, bounds: getAgentShapeBounds(editor, shape.id), isLocked: shape.isLocked }
          : null;
      })
      .filter(Boolean),
    canvasShapeCount: editor.getCurrentPageShapes().length,
    profilePolicy:
      "Profiles are deterministic metadata recorded on existing shapes. Analytical SQL uses visible query nodes.",
  };
}

async function createQuery(
  editor: Editor,
  args: ToolArguments,
  env: AgentToolEnvironment,
  onActivityShape?: (shapeId: string) => void
): Promise<ToolResult> {
  if (args.showTable !== undefined && typeof args.showTable !== "boolean")
    throw new Error("showTable must be a boolean.");
  const source = getDataShapeOrThrow(editor, requiredString(args, "sourceShapeId"));
  const sql = formatAgentSQL(requiredString(args, "sql"));
  const desiredName = optionalString(args, "name") ?? "agent_query";
  const shapeId = createShapeId();
  const size = getAutoExpandedSQLShapeSize(sql);
  editor.createShape<SQLTextAreaShape>({
    meta: agentPlacementMeta(),
    id: shapeId,
    type: "sql-text-area",
    ...getFallbackNodePosition(editor, source.id),
    props: {
      ...size,
      text: sql,
      name: getUniqueName(editor, desiredName),
      showTable: args.showTable === true,
    },
  });
  connectShapes(editor, source.id, shapeId);
  onActivityShape?.(shapeId);
  env.signal.throwIfAborted();
  let result: SQLShapeRunResult;
  try {
    result = await executeSQLShape(editor, env.data, shapeId, sql, env.signal, { includeSampleRows: true });
  } catch (error) {
    return boundedResult({
      ok: false,
      shapeId,
      name: editor.getShape<SQLTextAreaShape>(shapeId)?.props.name,
      error: error instanceof Error ? error.message : String(error),
      guidance: "Keep this visible query shape and update it with a materially different, simpler query.",
    });
  }
  if (!result.success) {
    return boundedResult({
      ok: false,
      shapeId,
      name: editor.getShape<SQLTextAreaShape>(shapeId)?.props.name,
      error: result.error || "The SQL query failed.",
      guidance: "Keep this visible query shape and update it with a materially different, simpler query.",
    });
  }
  const created = editor.getShape<SQLTextAreaShape>(shapeId);
  return boundedResult({
    ok: true,
    shapeId,
    name: created?.props.name,
    linkedTableId: created?.props.linkedTableId,
    bounds: getAgentShapeBounds(editor, shapeId),
    rowCount: result.rowCount,
    schema: result.outputSchema,
    sampleRows: result.sampleRows?.slice(0, SAMPLE_ROW_LIMIT) ?? [],
  });
}

async function runExistingQuery(editor: Editor, args: ToolArguments, env: AgentToolEnvironment): Promise<ToolResult> {
  const shapeId = requiredString(args, "shapeId") as TLShapeId;
  const shape = getShapeOrThrow(editor, shapeId);
  if (shape.type !== "sql-text-area") throw new Error(`Shape ${shapeId} is not a visible SQL query.`);
  const query = shape as SQLTextAreaShape;
  const sql = query.props.text.trim();
  let result: SQLShapeRunResult;
  try {
    result = await executeSQLShape(editor, env.data, query.id, sql, env.signal, { includeSampleRows: true });
  } catch (error) {
    return boundedResult({
      ok: false,
      shapeId: query.id,
      name: query.props.name,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return boundedResult({
    ok: result.success,
    shapeId: query.id,
    name: query.props.name,
    linkedTableId: editor.getShape<SQLTextAreaShape>(query.id)?.props.linkedTableId,
    error: result.success ? null : result.error || "The visible query failed.",
    rowCount: result.rowCount,
    schema: result.outputSchema,
    sampleRows: result.sampleRows?.slice(0, SAMPLE_ROW_LIMIT) ?? [],
  });
}

async function updateQuery(editor: Editor, args: ToolArguments, env: AgentToolEnvironment): Promise<ToolResult> {
  const shapeId = requiredString(args, "shapeId") as TLShapeId;
  const shape = getShapeOrThrow(editor, shapeId);
  if (shape.type !== "sql-text-area") throw new Error(`Shape ${shapeId} is not a SQL query.`);
  const query = shape as SQLTextAreaShape;
  const sql = formatAgentSQL(requiredString(args, "sql"));
  const desiredName = optionalString(args, "name");
  editor.updateShape<SQLTextAreaShape>({
    id: query.id,
    type: "sql-text-area",
    props: {
      text: sql,
      isDirty: true,
      error: null,
      ...(desiredName ? { name: getUniqueName(editor, desiredName, query.id) } : {}),
    },
  });
  env.signal.throwIfAborted();
  let result: SQLShapeRunResult;
  try {
    result = await executeSQLShape(editor, env.data, query.id, sql, env.signal, { includeSampleRows: true });
  } catch (error) {
    env.signal.throwIfAborted();
    if (editor.getShape(query.id))
      editor.updateShape<SQLTextAreaShape>({
        id: query.id,
        type: "sql-text-area",
        props: { error: error instanceof Error ? error.message : String(error), isDirty: true },
      });
    return boundedResult({
      ok: false,
      shapeId: query.id,
      name: editor.getShape<SQLTextAreaShape>(query.id)?.props.name,
      error: error instanceof Error ? error.message : String(error),
      guidance: "The attempted SQL remains visible. Change the SQL pattern materially before running it again.",
    });
  }
  env.signal.throwIfAborted();
  const updated = editor.getShape<SQLTextAreaShape>(query.id);
  if (!result.success) {
    return boundedResult({
      ok: false,
      shapeId: query.id,
      name: updated?.props.name,
      linkedTableId: updated?.props.linkedTableId,
      error: result.error || "The replacement SQL failed.",
      guidance: "The attempted SQL remains visible. Change the SQL pattern materially before running it again.",
    });
  }
  return boundedResult({
    ok: true,
    shapeId: query.id,
    name: updated?.props.name,
    linkedTableId: updated?.props.linkedTableId,
    rowCount: result.rowCount,
    schema: result.outputSchema,
    sampleRows: result.sampleRows?.slice(0, SAMPLE_ROW_LIMIT) ?? [],
  });
}

function barAggregationArgument(args: ToolArguments) {
  const value = barAggregations.find((mode) => mode === args.barAggregation);
  if (!value) throw new Error("Choose none, sum, average, count, or first for barAggregation.");
  return value;
}

async function createChart(editor: Editor, args: ToolArguments, env: AgentToolEnvironment): Promise<ToolResult> {
  const chartType = requiredString(args, "chartType");
  if (!["scatter", "line", "bar"].includes(chartType)) throw new Error(`Unsupported chart type ${chartType}.`);
  const sourceShapeId = requiredString(args, "sourceShapeId") as TLShapeId;
  const selected = getShapeOrThrow(editor, sourceShapeId);
  const resolvedId =
    "sourceShapeId" in selected.props && typeof selected.props.sourceShapeId === "string"
      ? selected.props.sourceShapeId
      : sourceShapeId;
  const source = selected.type === "sql-text-area" ? selected : getShapeOrThrow(editor, resolvedId);
  if (source.type !== "sql-text-area") throw new Error("Charts must use a SQL query shape as their source.");
  const query = source as SQLTextAreaShape;
  if (query.props.isDirty || query.props.stale || query.props.error || !query.props.lastRunStats) {
    const result = await executeSQLShape(editor, env.data, query.id, query.props.text.trim(), env.signal);
    if (!result.success) throw new Error(result.error || "The source query failed.");
  }
  env.signal.throwIfAborted();
  const x = requiredString(args, "x");
  const barAggregation = "barAggregation" in args ? barAggregationArgument(args) : "none";
  const y = chartType === "bar" && barAggregation === "count" ? optionalString(args, "y") : requiredString(args, "y");
  const color = optionalString(args, "color");
  const columns = new Set(
    (editor.getShape<SQLTextAreaShape>(query.id)?.props.outputSchema ?? []).map((column) => column.name)
  );
  for (const column of [x, y, color].filter((value): value is string => Boolean(value))) {
    if (!columns.has(column)) throw new Error(`Column ${column} is not in query ${query.props.name}.`);
  }
  const shapeId = createShapeId();
  const w = typeof args.w === "number" ? Math.max(400, Math.min(1200, args.w)) : 600;
  const h = typeof args.h === "number" ? Math.max(300, Math.min(1000, args.h)) : 400;
  if (args.isStacked === true && (!color || chartType !== "bar"))
    throw new Error("Stacking requires a bar chart with a grouping column.");
  editor.createShape<ChartShape>({
    meta: agentPlacementMeta(),
    id: shapeId,
    type: "chart-shape",
    ...getFallbackNodePosition(editor, query.id, "above", h),
    props: {
      sourceShapeId: query.id,
      chartType,
      barAggregation: "none",
      x,
      y,
      color,
      yAxisScale: ["default", "auto", "zero"].includes(String(args.yAxisScale)) ? String(args.yAxisScale) : "default",
      isStacked: typeof args.isStacked === "boolean" ? args.isStacked : Boolean(color && chartType === "bar"),
      limit: typeof args.limit === "number" ? Math.max(1, Math.min(10000, Math.round(args.limit))) : null,
      w,
      h,
      name: getUniqueName(editor, optionalString(args, "name") ?? "chart"),
    },
  });
  connectShapes(editor, query.id, shapeId);
  if (chartType === "bar" && barAggregation !== "none")
    await createBarQuery(editor, env.data, editor.getShape<ChartShape>(shapeId)!, barAggregation, env.signal);
  const props = editor.getShape<ChartShape>(shapeId)!.props;
  return {
    shapeId,
    sourceShapeId: props.sourceShapeId,
    chartType,
    x,
    y: props.y,
    color,
    bounds: getAgentShapeBounds(editor, shapeId),
  };
}

function createNote(editor: Editor, args: ToolArguments): ToolResult {
  const text = requiredString(args, "text");
  const anchorShapeId = optionalString(args, "anchorShapeId");
  const anchor = anchorShapeId ? getShapeOrThrow(editor, anchorShapeId) : null;
  const shapeId = createShapeId();
  const placement = getAgentPlacement(editor, getAgentLayout({}, anchor?.id ?? null, "summary"), anchor?.id ?? null, {
    w: 200,
    h: 200,
  });
  editor.createShape<TLNoteShape>({
    id: shapeId,
    type: "note",
    x: placement.x,
    y: placement.y,
    props: { richText: toRichText(text.slice(0, 4000)) },
  });
  return { shapeId, text: text.slice(0, MAX_TEXT_LENGTH) };
}

async function updateChart(editor: Editor, args: ToolArguments, env: AgentToolEnvironment): Promise<ToolResult> {
  const shape = getShapeOrThrow(editor, requiredString(args, "shapeId"));
  if (shape.type !== "chart-shape") throw new Error("The selected shape is not a chart.");
  const chart = shape as ChartShape;
  const changes: Partial<ChartShape["props"]> = {};
  if ("barAggregation" in args) changes.barAggregation = barAggregationArgument(args);
  for (const key of ["chartType", "x", "y", "yAxisScale"] as const) {
    if (key in args) changes[key] = requiredString(args, key);
  }
  if ("name" in args) changes.name = getUniqueName(editor, requiredString(args, "name"), chart.id);
  if ("color" in args) changes.color = args.color === null ? null : requiredString(args, "color");
  if ("isStacked" in args) {
    if (typeof args.isStacked !== "boolean") throw new Error("isStacked must be a boolean.");
    changes.isStacked = args.isStacked;
  }
  if ("limit" in args) {
    if (
      args.limit !== null &&
      (typeof args.limit !== "number" || !Number.isSafeInteger(args.limit) || args.limit < 1)
    ) {
      throw new Error("limit must be a positive integer or null.");
    }
    changes.limit = args.limit as number | null;
  }
  if (!Object.keys(changes).length) throw new Error("Provide at least one chart setting to change.");
  if (changes.chartType === "bar" && chart.props.chartType !== "bar" && !changes.barAggregation)
    changes.barAggregation = "none";
  const next = { ...chart.props, ...changes };
  if (!next.chartType || !["scatter", "line", "bar"].includes(next.chartType)) {
    throw new Error(`Unsupported chart type ${next.chartType}.`);
  }
  if (!["default", "auto", "zero"].includes(next.yAxisScale)) throw new Error("Unsupported y-axis scale.");
  const source = next.sourceShapeId ? editor.getShape(next.sourceShapeId as TLShapeId) : null;
  if (!source || source.type !== "sql-text-area")
    throw new Error("The chart is not connected to an existing SQL query.");
  const countRows = next.chartType === "bar" && next.barAggregation === "count";
  if (!next.x || (!next.y && !countRows)) throw new Error("Choose both x and y columns for the chart.");
  const query = source as SQLTextAreaShape;
  if (query.props.isDirty || query.props.stale || query.props.error || !query.props.lastRunStats) {
    const result = await executeSQLShape(editor, env.data, query.id, query.props.text.trim(), env.signal);
    if (!result.success) throw new Error(result.error || "The source query failed.");
  }
  env.signal.throwIfAborted();
  const schema = editor.getShape<SQLTextAreaShape>(query.id)?.props.outputSchema;
  if (!schema?.length) throw new Error("Run the chart's source query before editing its settings.");
  const columns = new Set(schema.map((column) => column.name));
  for (const column of [next.x, countRows ? null : next.y, next.color]) {
    if (column && !columns.has(column)) throw new Error(`Column ${column} is not in the chart's source query.`);
  }
  if (next.chartType !== "bar" || !next.color) {
    if (args.isStacked === true)
      throw new Error("Stacking requires a grouping column on a chart that supports stacking.");
    changes.isStacked = false;
  }
  editor.updateShape<ChartShape>({ id: chart.id, type: "chart-shape", props: changes });
  if (next.chartType === "bar" && changes.barAggregation && changes.barAggregation !== "none")
    await createBarQuery(editor, env.data, editor.getShape<ChartShape>(chart.id)!, changes.barAggregation, env.signal);
  const props = editor.getShape<ChartShape>(chart.id)!.props;
  return { ok: true, shapeId: chart.id, sourceShapeId: props.sourceShapeId, chart: props };
}

function updateNote(editor: Editor, args: ToolArguments): ToolResult {
  const shape = getShapeOrThrow(editor, requiredString(args, "shapeId"));
  if (shape.type !== "note") throw new Error("The selected shape is not a note.");
  const text = requiredString(args, "text");
  if (text.length > 4000) throw new Error("Keep note text within 4,000 characters.");
  editor.updateShape<TLNoteShape>({ id: shape.id, type: "note", props: { richText: toRichText(text) } });
  return { ok: true, shapeId: shape.id, text };
}

async function dispatchAgentCanvasTool(
  editor: Editor,
  tool: string,
  args: ToolArguments,
  onActivityShape: ((shapeId: string) => void) | undefined,
  env: AgentToolEnvironment
): Promise<ToolResult> {
  env.signal.throwIfAborted();
  switch (tool) {
    case "list_canvas_shapes": {
      const offset = typeof args.offset === "number" ? args.offset : 0;
      const badges = getCanvasBadges(editor);
      const shapes = badges.slice(offset, offset + 50).map(({ id, name }) => ({
        id,
        label: name.slice(0, 200),
        shapeType: editor.getShape(id as TLShapeId)?.type,
        bounds: getAgentShapeBounds(editor, id as TLShapeId),
      }));
      return boundedResult({
        shapes,
        total: badges.length,
        nextOffset: offset + shapes.length < badges.length ? offset + shapes.length : null,
        selectedShapeIds: editor.getSelectedShapeIds(),
      });
    }
    case "get_query_result": {
      const query = getDataShapeOrThrow(editor, requiredString(args, "shapeId"));
      if (query.type !== "sql-text-area") throw new Error("Choose a visible query with a loaded result.");
      const { lastRunStats, isRunning, isDirty, stale, error } = query.props;
      if (!lastRunStats || isRunning || isDirty || stale || error) throw new Error("The query has no current result.");
      const offset = typeof args.offset === "number" ? args.offset : 0;
      const limit = typeof args.limit === "number" ? args.limit : 20;
      const { rows } = await env.data.getQueryResultPage({ shapeId: query.id, offset, limit, signal: env.signal });
      env.signal.throwIfAborted();
      const current = editor.getShape<SQLTextAreaShape>(query.id)?.props;
      if (
        !current ||
        current.lastRunStats !== lastRunStats ||
        current.isRunning ||
        current.isDirty ||
        current.stale ||
        current.error
      )
        throw new Error("The query changed while reading its result.");
      // Wide results may need smaller pages to keep complete rows and a usable cursor.
      let page = rows;
      for (;;) {
        const nextOffset = offset + page.length;
        const result = boundedResult({
          shapeId: query.id,
          name: query.props.name,
          rowCount: lastRunStats.rowCount,
          offset,
          nextOffset: page.length && nextOffset < lastRunStats.rowCount ? nextOffset : null,
          rows: page,
        });
        if (!result.truncated || page.length <= 1) return result;
        page = page.slice(0, Math.floor(page.length / 2));
      }
    }
    case "get_canvas_context": {
      const requestedIds = Array.isArray(args.shapeIds)
        ? args.shapeIds.filter((id): id is string => typeof id === "string")
        : editor
            .getCurrentPageShapes()
            .filter(isContextShape)
            .slice(0, 50)
            .map((shape) => String(shape.id));
      return hydratePromptCanvasContext(editor, env.data, requestedIds, env.signal);
    }
    case "create_query":
      return createQuery(editor, args, env, onActivityShape);
    case "create_knob":
    case "update_knob": {
      const result = runAgentKnobTool(editor, args, tool === "update_knob");
      onActivityShape?.(result.shapeId);
      return result;
    }
    case "move_shapes":
      return moveShapes(editor, args);
    case "set_query_table":
      return setQueryTable(editor, args);
    case "run_query":
      return runExistingQuery(editor, args, env);
    case "update_query":
      return updateQuery(editor, args, env);
    case "create_chart":
      return createChart(editor, args, env);
    case "create_note":
      return createNote(editor, args);
    case "update_chart":
      return updateChart(editor, args, env);
    case "update_note":
      return updateNote(editor, args);
    case "compute_column_profiles":
      return boundedResult(await computeAgentProfiles(editor, args, env));
    case "create_lens":
    case "update_lens":
      return runLensTool(editor, args, env, tool === "update_lens", onActivityShape);
    case "create_summary":
      return createSummary(editor, args, env);
    default:
      throw new Error(`Unknown Kavla Agent tool ${tool}.`);
  }
}

export async function executeAgentCanvasTool(
  editor: Editor,
  tool: string,
  args: ToolArguments,
  onActivityShape: ((shapeId: string) => void) | undefined,
  env: AgentToolEnvironment
): Promise<ToolResult> {
  return dispatchAgentCanvasTool(editor, tool, args, onActivityShape, env);
}

function assertUnlocked(editor: Editor, shape: TLShape) {
  if (shape.isLocked || editor.getShapeAncestors(shape).some((ancestor) => ancestor.isLocked))
    throw new Error(`Shape ${shape.id} is locked.`);
}

function moveShapes(editor: Editor, args: ToolArguments): ToolResult {
  if (!Array.isArray(args.moves) || !args.moves.length || args.moves.length > 12)
    throw new Error("Supply between 1 and 12 moves.");
  const ids = new Set<TLShapeId>();
  const moves = args.moves.map((raw: unknown) => {
    if (!raw || typeof raw !== "object") throw new Error("Invalid move.");
    const item = raw as ToolArguments;
    const shape = getShapeOrThrow(editor, requiredString(item, "shapeId"));
    if (
      ![
        "data-source",
        "sql-text-area",
        "sql-result-table",
        "chart-shape",
        "lens-shape",
        "summary-shape",
        "note",
        "text",
        "image",
        "knob",
      ].includes(shape.type)
    )
      throw new Error(`Cannot move ${shape.type} with this tool.`);
    assertUnlocked(editor, shape);
    if (ids.has(shape.id)) throw new Error(`Duplicate move for ${shape.id}.`);
    ids.add(shape.id);
    if (
      typeof item.x !== "number" ||
      !Number.isFinite(item.x) ||
      typeof item.y !== "number" ||
      !Number.isFinite(item.y)
    )
      throw new Error("Moves require finite x and y coordinates.");
    const bounds = getAgentShapeBounds(editor, shape.id);
    if (!bounds) throw new Error(`Shape ${shape.id} has no canvas bounds.`);
    const pageOrigin = editor.getShapePageTransform(shape).applyToPoint({ x: 0, y: 0 });
    const origin = editor.getPointInParentSpace(shape, {
      x: pageOrigin.x + item.x - bounds.x,
      y: pageOrigin.y + item.y - bounds.y,
    });
    return { shape, origin, bounds: { ...bounds, x: item.x, y: item.y } };
  });
  const currentShapes = editor
    .getCurrentPageShapes()
    .filter((shape) => !["arrow", "agent-chat", "agent-blob"].includes(shape.type));
  for (const move of moves) {
    for (const other of currentShapes) {
      if (
        other.id === move.shape.id ||
        editor.hasAncestor(move.shape.id, other.id) ||
        editor.hasAncestor(other.id, move.shape.id)
      )
        continue;
      const bounds =
        moves.find((candidate) => candidate.shape.id === other.id)?.bounds ?? getAgentShapeBounds(editor, other.id);
      if (!bounds) continue;
      const a = move.bounds;
      if (
        a.x < bounds.x + bounds.w + 28 &&
        a.x + a.w + 28 > bounds.x &&
        a.y < bounds.y + bounds.h + 28 &&
        a.y + a.h + 28 > bounds.y
      )
        throw new Error(
          `Moving ${move.shape.id} would overlap ${other.id}. No shapes moved. Read canvasLayout and leave at least 30 units of clearance.`
        );
    }
  }
  editor.run(() => {
    for (const move of moves) {
      const meta = { ...move.shape.meta };
      // Growth correction should use the new neighborhood, not an old exact coordinate.
      if (meta.agentQueryLayout) meta.agentQueryLayout = { parentShapeId: null, placement: "right", order: 0 };
      editor.updateShape({ id: move.shape.id, type: move.shape.type, x: move.origin.x, y: move.origin.y, meta });
    }
  });
  return {
    ok: true,
    movedShapes: moves.map((move) => ({ id: move.shape.id, bounds: getAgentShapeBounds(editor, move.shape.id) })),
  };
}

function setQueryTable(editor: Editor, args: ToolArguments): ToolResult {
  const shape = getShapeOrThrow(editor, requiredString(args, "shapeId"));
  if (shape.type !== "sql-text-area") throw new Error("Table display requires a query shape.");
  const query = shape as SQLTextAreaShape;
  assertUnlocked(editor, query);
  if (typeof args.show !== "boolean") throw new Error("show must be a boolean.");
  if (query.props.isRunning) throw new Error("Wait for the query to finish before changing its table.");
  if (args.show && (query.props.isDirty || query.props.stale || query.props.error || !query.props.lastRunStats))
    throw new Error("Run the query successfully before showing its table.");
  const table = query.props.linkedTableId ? editor.getShape(query.props.linkedTableId as TLShapeId) : null;
  if (table && (table.type !== "sql-result-table" || (table as SQLResultTableShape).props.sourceShapeId !== query.id))
    throw new Error("The linked result table does not belong to this query.");
  if (table && !args.show) assertUnlocked(editor, table);
  let tableId = table?.id ?? null;
  editor.run(() => {
    if (args.show && !table) {
      tableId = createShapeId();
      editor.createShape<SQLResultTableShape>({
        meta: agentPlacementMeta(),
        id: tableId,
        type: "sql-result-table",
        ...getFallbackNodePosition(editor, query.id, "below"),
        props: { sourceShapeId: query.id, w: 400, h: 300 },
      });
      connectShapes(editor, query.id, tableId);
    } else if (!args.show && table) {
      disconnectShapes(editor, query.id, table.id);
      editor.deleteShape(table.id);
      tableId = null;
    }
    editor.updateShape<SQLTextAreaShape>({
      id: query.id,
      type: query.type,
      props: { showTable: args.show as boolean, linkedTableId: tableId },
    });
  });
  return {
    ok: true,
    shapeId: query.id,
    linkedTableId: tableId,
    showTable: args.show,
    bounds: tableId ? getAgentShapeBounds(editor, tableId) : null,
  };
}

export function ensureAgentFinalQueryTable(editor: Editor, run: AgentRun): boolean {
  const call = [...run.tools]
    .reverse()
    .find((call) => call.success && ["create_query", "update_query", "run_query"].includes(call.tool));
  const shapeId = call?.result?.shapeId;
  if (typeof shapeId !== "string") return false;
  const shape = editor.getShape(shapeId as TLShapeId);
  if (shape?.type !== "sql-text-area") return false;
  const query = shape as SQLTextAreaShape;
  if (query.isLocked || editor.getShapeAncestors(query).some((ancestor) => ancestor.isLocked)) return false;
  if (
    query.props.isRunning ||
    query.props.isDirty ||
    query.props.stale ||
    query.props.error ||
    !query.props.lastRunStats
  )
    return false;
  if (query.props.linkedTableId && editor.getShape(query.props.linkedTableId as TLShapeId)) return false;
  // Respect an explicit decision to hide this display later in the turn.
  const displayCall = [...run.tools]
    .reverse()
    .find((call) => call.success && call.tool === "set_query_table" && call.arguments.shapeId === shapeId);
  if (displayCall?.arguments.show === false) return false;
  setQueryTable(editor, { shapeId, show: true });
  return true;
}

function createSummary(editor: Editor, args: ToolArguments, env: AgentToolEnvironment): ToolResult {
  const question = requiredString(args, "question");
  const answer = requiredString(args, "answer");
  if (!Array.isArray(args.sections) || !Array.isArray(args.artifacts))
    throw new Error("Summary sections and evidence artifacts are required.");
  const sections: SummarySection[] = args.sections.slice(0, 8).map((raw) => {
    const section = raw as ToolArguments;
    return { title: requiredString(section, "title"), body: requiredString(section, "body") };
  });
  const artifacts: SummaryArtifact[] = args.artifacts.slice(0, 6).map((raw) => {
    const artifact = raw as ToolArguments;
    const shape = getShapeOrThrow(editor, requiredString(artifact, "shapeId"));
    return {
      shapeId: shape.id,
      title: requiredString(artifact, "title"),
      note: requiredString(artifact, "note"),
      kind: shape.type,
    };
  });
  const id = createShapeId();
  editor.createShape<SummaryShape>({
    meta: agentPlacementMeta(),
    id,
    type: "summary-shape",
    ...getFallbackNodePosition(editor, (artifacts[0]?.shapeId as TLShapeId | undefined) ?? null, "below"),
    props: {
      name: optionalString(args, "name") || "Summary",
      question,
      answer,
      sections,
      artifacts,
      sourceJobId: env.runId,
    },
  });
  return {
    ok: true,
    shapeId: id,
    question,
    answer,
    bounds: getAgentShapeBounds(editor, id),
    evidenceShapeIds: artifacts.map((artifact) => artifact.shapeId),
  };
}

export async function hydratePromptCanvasContext(
  editor: Editor,
  data: AgentToolEnvironment["data"],
  shapeIds?: string[],
  signal?: AbortSignal
) {
  const context = buildPromptCanvasContext(editor, shapeIds);
  const shapes = context.shapes as Record<string, unknown>[];
  await Promise.all(
    shapes
      .filter((shape) => shape.type === "query")
      .slice(0, 6)
      .map(async (shape) => {
        if (shape.isRunning || shape.isDirty || shape.stale || shape.error) return;
        try {
          shape.sampleRows = await getAgentDataPreview(editor, String(shape.id), data, 5, signal);
        } catch (error) {
          signal?.throwIfAborted();
          shape.previewUnavailable = error instanceof Error ? error.message : String(error);
        }
      })
  );
  return boundedResult(context);
}
