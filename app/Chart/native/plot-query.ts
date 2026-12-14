import { Query, verbatim } from "@uwdata/mosaic-sql";
import type { ChartData, XKind } from "./chart-data.ts";

export type PlotInput = {
  source: string;
  rawX: string;
  integerX: boolean;
  rawY: string;
  valueX: string;
  group: string;
  integerGroup?: string;
  color: boolean;
  xKind: XKind;
  xLog: boolean;
  yLog: boolean;
  includeZero: boolean;
  eligible: string;
  width: number;
  columns: number;
  rows: number;
  approx?: boolean;
  viewport?: Pick<ChartData, "x" | "y" | "groups"> & { density?: boolean };
};

export const colorLimit = 8;

// Categories retain first-observation order, including categories with no eligible Y values.
export const categoryIDs = `categories AS (SELECT label_x, min(ord) AS first_ord FROM raw GROUP BY label_x),
  category_ids AS (SELECT label_x, row_number() OVER (ORDER BY first_ord)-1 AS cid FROM categories)`;
export const categoryJoin = "JOIN category_ids ON raw.label_x IS NOT DISTINCT FROM category_ids.label_x";

// Scatter plots and selection masks must use identical arithmetic, particularly at cell edges.
export function axisCoordinateSQL(field: string, lo: string, hi: string, log: boolean) {
  const scale = (value: string) =>
    log ? `ln(CASE WHEN ${value} > 0 THEN ${value} END)` : `CAST((${value}) AS DOUBLE)`;
  // domain() expands a constant axis symmetrically in its scale space.
  return `CASE WHEN ${lo} = ${hi} THEN 0.5 ELSE (${scale(field)} - ${scale(lo)}) / (${scale(hi)} - ${scale(lo)}) END`;
}

export function binCoordinateSQL(axis: string, bins: number) {
  return `least(${bins - 1}, greatest(0, ${axis}*${bins}))`;
}

export function axisCoordinates(
  p: PlotInput,
  y: string,
  bounds = { xmin: "xmin", xmax: "xmax", ymin: "ymin", ymax: "ymax" }
) {
  if (p.viewport) {
    const [xmin, xmax] = p.viewport.x.domain;
    const [ymin, ymax] = p.viewport.y.domain;
    if (![xmin, xmax, ymin, ymax].every(Number.isFinite) || xmin >= xmax || ymin >= ymax)
      throw new Error("Invalid zoom range.");
    bounds = { xmin: String(xmin), xmax: String(xmax), ymin: String(ymin), ymax: String(ymax) };
  }
  const category = p.xKind === "category";
  const x = axisCoordinateSQL(
    "vx",
    category ? "-0.5" : bounds.xmin,
    category ? "greatest(0.5, category_count - 0.5)" : bounds.xmax,
    p.xLog
  );
  const ny = axisCoordinateSQL(
    y,
    p.includeZero && !p.viewport ? `least(0, ${bounds.ymin})` : bounds.ymin,
    p.includeZero && !p.viewport ? `greatest(0, ${bounds.ymax})` : bounds.ymax,
    p.yLog
  );
  return { x, y: ny };
}

export function coordinates(p: PlotInput, y: string) {
  const position = axisCoordinates(p, y);
  return `${position.x} AS nx, ${position.y} AS ny`;
}

export function paletteCTEs(frequency = "count(*)", source = "visible") {
  // Tie-break by the displayed label even when density aggregation uses integer keys.
  const order = "frequency DESC, g::VARCHAR NULLS FIRST";
  return `, top_colors AS (
    SELECT g, ${frequency} AS frequency FROM ${source} GROUP BY g ORDER BY ${order} LIMIT ${colorLimit}),
    palette AS (SELECT g, row_number() OVER (ORDER BY ${order}) AS color_id FROM top_colors)`;
}

// Header, category and palette records share the Arrow response with the plotted marks.
export function plotQuery(
  ctes: string,
  p: PlotInput,
  marks: string,
  options: {
    stats?: string;
    categoryFilter?: string;
    separateStats?: boolean;
  }
) {
  const parts = [`SELECT 2 AS part, * FROM marks`];
  if (!options.separateStats) parts.push(`SELECT 0 AS part, *${options.stats ?? ""} FROM stats`);
  if (p.color) parts.push("SELECT 3 AS part, color_id AS ord, g::VARCHAR AS g FROM palette");
  if (p.xKind === "category")
    parts.push(`SELECT 1 AS part, cid AS ord, label_x FROM category_ids ${options.categoryFilter ?? ""}`);
  const sql = `${ctes}, marks AS (${marks}) ${parts.join(" UNION ALL BY NAME ")}`;
  return Query.from(verbatim(`(${sql}) AS chart_snapshot`))
    .select("*")
    .orderby("part", "ord");
}

export function observationStats(from: string, categorical: boolean, extra = "") {
  return `SELECT count(*) AS total, count(*) FILTER (WHERE eligible) AS valid,
    min(vx) FILTER (WHERE eligible) AS xmin, max(vx) FILTER (WHERE eligible) AS xmax,
    min(vy) FILTER (WHERE eligible) AS ymin, max(vy) FILTER (WHERE eligible) AS ymax,
    ${categorical ? "(SELECT count(*) FROM category_ids)" : "0"} AS category_count,
    total - valid AS excluded${extra} FROM ${from}`;
}
