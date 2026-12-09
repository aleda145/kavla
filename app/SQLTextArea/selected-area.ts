import type { Editor, TLShapeId } from "tldraw";
import { tokenizeSQL } from "../Knob/knobSQL";
import {
  clusteredRowsSQL,
  identifier,
  readSelection,
  selectionSQL,
  type ChartSelection,
} from "../Chart/native/selection";
import { quoteSqlString, stripTrailingSemicolons } from "../src/duckdb/sql";
import type { ChartShape } from "../Chart/chart-shape-types";
import { chartAreaValue, readChartSelections } from "../Chart/native/chart-selection";
import { extractTableNames } from "../util/parseSql";
import type { SQLTextAreaShape } from "./sql-text-area-types";

export type ChartRowsRelation =
  | { name: string; kind: "selection"; drawingId?: string }
  | { name: string; kind: "clustered" }
  | { name: string; kind: "cluster"; label: string };

// Replacing a generated selection query must preserve any joins, expressions, or filters the user added.
export function isPlainSelectionQuery(sql: string, relation: ChartRowsRelation) {
  if (relation.kind === "clustered") return false;
  const match = /^\s*SELECT\s+\*\s+FROM\s+("(?:[^"]|"")*"|[a-z_][a-z0-9_]*)\s*;?\s*$/i.exec(sql);
  if (!match) return false;
  const table = match[1].startsWith('"') ? match[1].slice(1, -1).replaceAll('""', '"') : match[1];
  return table.toLowerCase() === relation.name.toLowerCase();
}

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

function savedRelation(query: SQLTextAreaShape): ChartRowsRelation | undefined {
  const rows = query.meta.chartRows;
  if (!rows || typeof rows !== "object" || !("name" in rows) || typeof rows.name !== "string") return;
  if (rows.kind === "clustered") return { name: rows.name, kind: rows.kind };
  if (rows.kind === "cluster" && typeof rows.label === "string")
    return { name: rows.name, kind: rows.kind, label: rows.label };
  if (rows.kind === "selection" && (rows.drawingId === undefined || typeof rows.drawingId === "string"))
    return { name: rows.name, kind: rows.kind, drawingId: rows.drawingId };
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

export function queriesForSelectedArea(editor: Editor, chartId: TLShapeId) {
  return editor.getCurrentPageShapes().filter((shape): shape is SQLTextAreaShape => {
    if (shape.type !== "sql-text-area") return false;
    const bound = selectedAreaChartId(shape as SQLTextAreaShape);
    return bound === chartId;
  });
}

export function getSelectedAreaSource(editor: Editor, sql: string, query?: SQLTextAreaShape) {
  if (!query || !sql.includes("_")) return null;
  let chartId = selectedAreaChartId(query);
  const saved = savedRelation(query);
  const shapes = editor.getCurrentPageShapes();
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
      if ((shape.type === "sql-text-area" || shape.type === "data-source") && "name" in shape.props)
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
      ? editor.getShape<SQLTextAreaShape>(chart.props.sourceShapeId as TLShapeId)
      : undefined;
  return {
    relations: [...bindings.keys()],
    bindings: [...bindings.values()],
    chartId,
    chart: chart?.type === "chart-shape" ? chart : undefined,
    source: source?.type === "sql-text-area" ? source : undefined,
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
  const sourceId = area.source.id;
  const regions = readChartSelections(chartAreaValue(editor, area.chart), area.chart.id).filter(
    (r) => r.sourceId === sourceId
  );
  const limit = area.chart.props.limit;
  const input = `SELECT * FROM ${identifier(area.source.props.name)}${limit == null ? "" : ` LIMIT ${Math.max(1, Math.floor(limit))}`}`;
  const tables = area.bindings.map((row) => {
    let rows: string;
    if (row.kind === "selection") {
      const selected = row.drawingId ? regions.filter((region) => region.drawingId === row.drawingId) : regions;
      rows = selectionSQL(input, selected);
    } else {
      rows = clusteredRowsSQL(input, regions);
      if (row.kind === "cluster") rows = `SELECT * FROM (${rows}) WHERE cluster = ${quoteSqlString(row.label)}`;
    }
    return `${identifier(row.name)} AS (${rows})`;
  });
  return `WITH ${tables.join(",\n")}\nSELECT * FROM (${stripTrailingSemicolons(sql)}) AS kavla_area_query`;
}
