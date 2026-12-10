import { Query, bin2d, count, min, max, verbatim } from "@uwdata/mosaic-sql";
import type { ChartQuery } from "./chart-data.ts";
import { chartValueSQL } from "./selection.ts";
import { quoteDottedIdentifier, quoteSqlString } from "../../src/duckdb/sql.ts";
import { pointBudget } from "./planner.ts";
import {
  categoryIDs,
  categoryJoin,
  colorLimit,
  coordinates,
  observationStats,
  paletteCTEs,
  plotQuery,
  type PlotInput,
} from "./plot-query.ts";

function densityMarks(columns: number, rows: number, color: boolean, snapshot: boolean) {
  const colorCounts: Record<string, ReturnType<typeof verbatim>> = {};
  if (color) {
    for (let id = 1; id <= colorLimit; id++)
      colorCounts[`color_${id}`] = verbatim(`count(*) FILTER (WHERE color_id = ${id})`);
  }
  const input = Query.from(color ? "density_input" : "visible");
  const cells = bin2d(
    snapshot ? input.where("large") : input,
    verbatim(`least(${columns - 1}, greatest(0, nx*${columns}))`),
    verbatim(`least(${rows - 1}, greatest(0, ny*${rows}))`),
    { count: count(), x_min: min("vx"), x_max: max("vx"), y_min: min("vy"), y_max: max("vy"), ...colorCounts },
    columns,
    []
  );
  return Query.from({ cells }).select("count", "x_min", "x_max", "y_min", "y_max", ...Object.keys(colorCounts), {
    ord: verbatim("NULL::BIGINT"),
    nx: verbatim(`((index % ${columns})+0.5)/${columns}`),
    ny: verbatim(`(floor(index / ${columns})+0.5)/${rows}`),
  });
}

function scatterMarks(p: PlotInput, ctes: string, mode: "density" | "points" | "snapshot") {
  if (p.color) {
    ctes += paletteCTEs();
    if (mode !== "points")
      ctes += `, density_input AS (
      SELECT visible.*, color_id FROM visible LEFT JOIN palette ON visible.g IS NOT DISTINCT FROM palette.g)`;
  }
  const marks: string[] = [];
  if (mode !== "density") {
    const ord = p.xKind === "category" ? "ord" : "row_number() OVER () AS ord";
    marks.push(`SELECT ${ord}, nx, ny, vx AS x_min, vy AS y_min, CAST(source_x AS VARCHAR) AS label_x,
      CAST(source_y AS VARCHAR) AS label_y, g, 0 AS run, 0::DOUBLE AS y0 FROM visible${mode === "snapshot" ? " WHERE NOT large" : ""}`);
  }
  if (mode !== "points") marks.push(String(densityMarks(p.columns, p.rows, p.color, mode === "snapshot")));
  return plotQuery(ctes, p, marks.join(" UNION ALL BY NAME "), { separateStats: mode !== "snapshot" });
}

// Read the result view once even for volatile expressions, sampling and saved limits.
// Keep the original axis types until a point or a categorical axis actually needs a label.
function snapshotPlot(p: PlotInput) {
  const categorical = p.xKind === "category";
  const x = categorical ? "cid" : chartValueSQL("source_x", p.xKind === "time" ? "time" : "number");
  const rawX = categorical
    ? `CAST(${p.rawX} AS VARCHAR) AS label_x, row_number() OVER () AS ord`
    : `${p.rawX} AS source_x`;
  const ctes = `WITH raw AS MATERIALIZED (SELECT ${rawX}, ${p.rawY} AS source_y, ${p.group} AS g FROM (${p.source}) s),
    ${categorical ? `${categoryIDs},` : ""}
    observations AS NOT MATERIALIZED (SELECT raw.*, ${categorical ? "raw.label_x AS source_x," : ""} ${x} AS vx,
      TRY_CAST(source_y AS DOUBLE) AS vy FROM raw ${categorical ? categoryJoin : ""}),
    stats AS (${observationStats(`(SELECT vx, vy, ${p.eligible} AS eligible FROM observations)`, categorical)}),
    visible AS NOT MATERIALIZED (SELECT observations.*, ${coordinates(p, "vy")}, valid > ${pointBudget} AS large
      FROM observations CROSS JOIN stats WHERE ${p.eligible})`;
  return scatterMarks(p, ctes, "snapshot");
}

// A pass-through shape can still refer to a volatile view or a generated column.
async function readOnlyTable(query: ChartQuery, table: string, resultSQL: string) {
  const parts = table.split(".");
  const [database, schema, name] = parts.length === 2 ? [parts[0], "main", parts[1]] : parts;
  // Bind the revision-qualified result view without scanning it. A missing view takes
  // the normal restoration path, which also attaches the database before the catalog lookup.
  const check = `SELECT EXISTS (SELECT 1 FROM duckdb_tables() t JOIN duckdb_databases() d USING (database_oid)
    WHERE d.readonly AND d.type = 'duckdb' AND t.database_name = ${quoteSqlString(database)}
      AND t.schema_name = ${quoteSqlString(schema)} AND t.table_name = ${quoteSqlString(name)}
      AND t.sql NOT ILIKE '%GENERATED%') AS stable
    UNION ALL (SELECT false FROM (${resultSQL}) result_view LIMIT 0)`;
  const [catalog] = (await query(Query.from(verbatim(`(${check}) AS chart_source`)).select("*"))).toArray();
  return catalog.stable ? quoteDottedIdentifier([database, schema, name].join(".")) : null;
}

export async function scatterPlot(query: ChartQuery, p: PlotInput, table: string | undefined, stamp: string) {
  const source = table && p.xKind !== "category" ? await readOnlyTable(query, table, p.source) : null;
  if (!source) {
    const plot = snapshotPlot(p);
    return { records: (await query(plot)).toArray(), plotQuery: plot };
  }

  // Pin the verified table for both reads, including if the shape's result view is replaced.
  const xy = `${p.valueX} AS vx, TRY_CAST(${p.rawY} AS DOUBLE) AS vy`;
  const observations = `(SELECT vx, vy, ${p.eligible} AS eligible FROM (SELECT ${xy} FROM ${source} s))`;
  const bounds = Query.from(verbatim(`(${stamp}${observationStats(observations, false)}) AS scatter_bounds`)).select(
    "*",
    { part: verbatim("0") }
  );
  const [stats] = (await query(bounds)).toArray();
  if (!Number(stats.valid)) return { records: [stats], plotQuery: bounds };
  const mode = Number(stats.valid) > pointBudget ? "density" : "points";
  // Values here come only from the finite DuckDB aggregate results.
  const limits = ["xmin", "xmax", "ymin", "ymax"].map((key) => {
    const value = Number(stats[key]);
    if (!Number.isFinite(value)) throw new Error(`Invalid scatter bound ${key}.`);
    return `${value}::DOUBLE AS ${key}`;
  });
  const labels = mode === "points" ? `, ${p.rawX} AS source_x, ${p.rawY} AS source_y` : "";
  const group = p.color || mode === "points" ? `, ${p.group} AS g` : "";
  const ctes = `${stamp}WITH observations AS (SELECT ${xy}${labels}${group} FROM ${source} s),
    visible AS (SELECT observations.*, ${coordinates(p, "vy")} FROM observations
      CROSS JOIN (SELECT ${limits.join(", ")}) bounds WHERE ${p.eligible})`;
  const plot = scatterMarks(p, ctes, mode);
  return { records: [stats, ...(await query(plot)).toArray()], plotQuery: plot };
}
