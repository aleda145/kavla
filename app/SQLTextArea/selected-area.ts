import { isPythonShape, isSQLShape, type PythonShape, type QueryNodeShape } from "../QueryNode/types.ts";
import type { Editor, TLShapeId } from "tldraw";
import { tokenizeSQL } from "../Knob/knobSQL.ts";
import {
  clusteredRowsSQL,
  identifier,
  readSelection,
  selectionSQL,
  type ChartSelection,
} from "../Chart/native/selection.ts";
import { quoteSqlString, stripTrailingSemicolons } from "../src/duckdb/sql.ts";
import type { ChartShape } from "../Chart/chart-shape-types";
import { chartAreaValue, readChartSelections } from "../Chart/native/chart-selection.ts";
import { extractTableNames } from "../util/parseSql.ts";
import type { SQLTextAreaShape } from "./sql-text-area-types";
import { sqlPageShapes } from "./sqlPageShapes.ts";

export type ChartRowsRelation =
  | { name: string; kind: "selection"; drawingId?: string }
  | { name: string; kind: "clustered" }
  | { name: string; kind: "cluster"; label: string };

export function chartRowsRelations(chartName: string, regions: ChartSelection[]) {
  const selected: ChartRowsRelation = { name: `${chartName}_selected`, kind: "selection" };
  const allSelected: ChartRowsRelation = { name: `${chartName}_all_selected`, kind: "selection" };
  const clustered: ChartRowsRelation = { name: `${chartName}_clustered`, kind: "clustered" };
  const areas = regions.map((region, index): ChartRowsRelation => ({
    name: `${chartName}_area_${index + 1}`,
    kind: "selection",
    drawingId: region.drawingId,
  }));
  const clusters = new Map<string, ChartRowsRelation>();
  const used = new Set([selected, allSelected, clustered, ...areas].map(({ name }) => name.toLowerCase()));
  for (const { groupName } of regions) {
    if (!groupName || clusters.has(groupName)) continue;
    let name = `${chartName}_${groupName}`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${chartName}_${groupName}_${n}`;
    used.add(name.toLowerCase());
    clusters.set(groupName, { name, kind: "cluster", label: groupName });
  }
  return { selected, allSelected, clustered, areas, clusters };
}

function readChartRelation(rows: unknown): ChartRowsRelation | undefined {
  if (!rows || typeof rows !== "object" || !("name" in rows) || typeof rows.name !== "string" || !("kind" in rows))
    return;
  if (rows.kind === "clustered") return { name: rows.name, kind: rows.kind };
  if (rows.kind === "cluster" && "label" in rows && typeof rows.label === "string")
    return { name: rows.name, kind: rows.kind, label: rows.label };
  if (rows.kind === "selection") {
    if (!("drawingId" in rows) || rows.drawingId === undefined) return { name: rows.name, kind: rows.kind };
    if (typeof rows.drawingId === "string") return { name: rows.name, kind: rows.kind, drawingId: rows.drawingId };
  }
}

function tokenName(token: ReturnType<typeof tokenizeSQL>[number]) {
  const text = token.kind === "identifier" ? token.text.slice(1, -1).replaceAll('""', '"') : token.text;
  return text.toLowerCase();
}

export function getSelectedAreaReferences(sql: string, names: string[]) {
  const tokens = tokenizeSQL(sql).filter((token) => token.kind !== "ignored");
  return tokens.filter(
    (token, index) =>
      (token.kind === "code" || token.kind === "identifier") &&
      names.includes(tokenName(token)) &&
      tokens[index - 1]?.text !== "."
  );
}

export function selectedAreaChartId(query?: SQLTextAreaShape): TLShapeId | undefined {
  if (typeof query?.meta.selectedAreaChartId === "string") return query.meta.selectedAreaChartId as TLShapeId;
  // Earlier files embedded a copy of the polygon in the query. Its chart ID is the durable link.
  if (typeof query?.meta.nativeSelection !== "string") return undefined;
  try {
    return readSelection(query.meta.nativeSelection)?.chartId as TLShapeId | undefined;
  } catch {
    return undefined;
  }
}

export function savedPythonChartRows(node: PythonShape) {
  const saved: { chartId: string; row: ChartRowsRelation }[] = [];
  if (Array.isArray(node.meta.pythonChartInputs)) {
    for (const binding of node.meta.pythonChartInputs) {
      if (!binding || typeof binding !== "object" || !("chartId" in binding) || typeof binding.chartId !== "string")
        continue;
      const row = readChartRelation(binding);
      if (row) saved.push({ chartId: binding.chartId, row });
    }
  } else {
    // The first Python draft of a chart query inherits the generated SQL binding.
    const row = readChartRelation(node.meta.chartRows);
    if (row && typeof node.meta.selectedAreaChartId === "string")
      saved.push({ chartId: node.meta.selectedAreaChartId, row });
  }
  return saved;
}

export function queriesForSelectedArea(editor: Editor, chartId: TLShapeId) {
  return sqlPageShapes(editor).filter((shape): shape is QueryNodeShape => {
    if (isPythonShape(shape)) return !!shape.props.upstreamShapeIds?.includes(chartId);
    return isSQLShape(shape) && selectedAreaChartId(shape) === chartId;
  });
}

export function drawingQueryId(editor: Editor, chartId: TLShapeId, kind: "selection" | "clustered") {
  return queriesForSelectedArea(editor, chartId).find((query) => {
    if (isPythonShape(query))
      return savedPythonChartRows(query).some((binding) => binding.chartId === chartId && binding.row.kind === kind);
    return getSelectedAreaSource(editor, query.props.text, query)?.bindings.some((row) => row.kind === kind);
  })?.id;
}

export function getSelectedAreaSource(editor: Editor, sql: string, query?: SQLTextAreaShape) {
  if (!query || !sql.includes("_")) return null;
  let chartId = selectedAreaChartId(query);
  const saved = readChartRelation(query.meta.chartRows);
  const shapes = sqlPageShapes(editor);
  const charts = shapes.filter((shape): shape is ChartShape => shape.type === "chart-shape");
  const candidates = chartId
    ? charts.filter((chart) => chart.id === chartId)
    : charts.filter((chart) => chart.props.sourceShapeId !== query.id);
  // Most canvas SQL has no chart input. Skip tokenizing it on each editor update.
  const text = sql.toLowerCase();
  const mentionsChart = candidates.some((chart) =>
    text.includes(chart.props.name.toLowerCase().replaceAll('"', '""') + "_")
  );
  if (!saved && !mentionsChart) return null;

  const tokens = tokenizeSQL(sql).filter((token) => token.kind !== "ignored");
  const names = new Set(
    chartId
      ? tokens
          .filter((token, i) => (token.kind === "code" || token.kind === "identifier") && tokens[i - 1]?.text !== ".")
          .map(tokenName)
      : extractTableNames(sql).map((name) => name.toLowerCase())
  );
  for (const [i, token] of tokens.entries()) {
    if (tokens[i + 1]?.text.toLowerCase() === "as" && tokens[i + 2]?.text === "(") names.delete(tokenName(token));
  }
  if (!chartId) {
    for (const shape of shapes) {
      if ((shape.type === "query-node" || shape.type === "data-source") && "name" in shape.props)
        names.delete(String(shape.props.name).toLowerCase());
    }
  }

  const bindings = new Map<string, ChartRowsRelation>();
  // Keep the generated input bound to its original drawing if its number or chart name changes.
  if (saved && names.delete(saved.name.toLowerCase())) bindings.set(saved.name.toLowerCase(), saved);
  const matches = candidates.flatMap((chart) => {
    const prefix = chart.props.name.toLowerCase() + "_";
    if (![...names].some((name) => name.startsWith(prefix))) return [];
    const regions = readChartSelections(chartAreaValue(editor, chart), chart.id);
    const rows = chartRowsRelations(chart.props.name, regions);
    const matching = [rows.selected, rows.allSelected, rows.clustered, ...rows.areas, ...rows.clusters.values()].filter(
      (row) => names.has(row.name.toLowerCase())
    );
    return matching.length ? [{ chart, matching }] : [];
  });
  const connected = matches.filter(({ chart }) => query.props.upstreamShapeIds?.includes(chart.id));
  const choices = connected.length ? connected : matches;
  if (choices.length === 1) chartId ??= choices[0].chart.id;
  for (const { matching } of choices) {
    for (const row of matching) bindings.set(row.name.toLowerCase(), row);
  }
  if (!bindings.size) return null;
  const chart = chartId ? editor.getShape<ChartShape>(chartId) : undefined;
  const source =
    chart?.type === "chart-shape" && chart.props.sourceShapeId
      ? editor.getShape<QueryNodeShape>(chart.props.sourceShapeId as TLShapeId)
      : undefined;
  return {
    relations: [...bindings.keys()],
    bindings: [...bindings.values()],
    chartId,
    chart: chart?.type === "chart-shape" ? chart : undefined,
    source: source?.type === "query-node" ? source : undefined,
  };
}

export function resolveSelectedAreaSQL(editor: Editor, sql: string, shapeId?: TLShapeId): string {
  const shape = shapeId ? editor.getShape<SQLTextAreaShape>(shapeId) : undefined;
  const area = getSelectedAreaSource(editor, sql, shape);
  if (!area) return sql;
  const relation = area.relations.join(" and ");
  if (!area.chartId) throw new Error(`Choose a source chart for ${relation} in this query.`);
  if (!area.chart) throw new Error(`The chart for ${relation} no longer exists.`);
  if (!area.source) throw new Error(`Connect the chart for ${relation} to a source query.`);
  const selectRows = chartRowsSQL(editor, area.chart, area.source);
  const tables = area.bindings.map((row) => `${identifier(row.name)} AS (${selectRows(row)})`);
  return `WITH ${tables.join(",\n")}\nSELECT * FROM (${stripTrailingSemicolons(sql)}) AS kavla_area_query`;
}

// Both languages filter the chart's limited input with the same drawing geometry.
export function chartRowsSQL(editor: Editor, chart: ChartShape, source: QueryNodeShape) {
  const regions = readChartSelections(chartAreaValue(editor, chart), chart.id).filter((r) => r.sourceId === source.id);
  const limit = chart.props.limit;
  const input = `SELECT * FROM ${identifier(source.props.name)}${limit == null ? "" : ` LIMIT ${Math.max(1, Math.floor(limit))}`}`;
  return (row: ChartRowsRelation) => {
    if (row.kind === "selection") {
      const selected = row.drawingId ? regions.filter((region) => region.drawingId === row.drawingId) : regions;
      return selectionSQL(input, selected);
    }
    const rows = clusteredRowsSQL(input, regions);
    return row.kind === "cluster" ? `SELECT * FROM (${rows}) WHERE cluster = ${quoteSqlString(row.label)}` : rows;
  };
}
