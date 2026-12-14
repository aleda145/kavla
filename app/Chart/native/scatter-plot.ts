import { Query, bin2d, count, min, max, verbatim, type SelectQuery } from "@uwdata/mosaic-sql";
import type { ChartQuery } from "./chart-data.ts";
import { chartValueSQL, identifier } from "./selection.ts";
import { quoteDottedIdentifier, quoteSqlString } from "../../src/duckdb/sql.ts";
import { pointBudget } from "./planner.ts";
import {
  axisCoordinates,
  binCoordinateSQL,
  categoryIDs,
  categoryJoin,
  colorLimit,
  coordinates,
  observationStats,
  paletteCTEs,
  plotQuery,
  type PlotInput,
} from "./plot-query.ts";

export const zoomGridScale = 4;

// Keep the full resolution on sparse plots. If the fine grid would exceed
// the normal 256 × 256 cell budget, merge adjacent cells before Arrow export.
// Only the aggregated cells are buffered. Points always fit the budget.
function scatterQuery(ctes: string, p: PlotInput, marks: string, options: Parameters<typeof plotQuery>[3]) {
  const maxCells = 256 * 256;
  if (!p.approx || p.columns * p.rows <= maxCells) return plotQuery(ctes, p, marks, options);
  const colors = p.color
    ? Object.keys(densityColorCounts(false))
        .map((key) => `, sum(${key})::BIGINT AS ${key}`)
        .join("")
    : "";
  // Large grids can still fit at 2x if many cells are empty. Fold only
  // overflowing levels, always by powers of two to preserve overview bins.
  let level = "fine";
  let divisor = 1;
  ctes += `, fine AS MATERIALIZED (${marks})`;
  const levels: string[] = [];
  while (p.columns * p.rows > maxCells * divisor * divisor) {
    const size = `${level}_size`;
    ctes += `, ${size} AS (SELECT count(*) > ${maxCells} AS overflow FROM ${level})`;
    levels.push(`SELECT ${level}.*, ${divisor} AS divisor FROM ${level}, ${size} WHERE NOT overflow`);
    divisor *= 2;
    const columns = p.columns / divisor;
    const rows = p.rows / divisor;
    ctes += `, folded_${divisor} AS MATERIALIZED (
      SELECT (floor(nx * ${columns}) + 0.5) / ${columns} AS nx,
        (floor(ny * ${rows}) + 0.5) / ${rows} AS ny, sum("count")::BIGINT AS "count",
        min(x_min) AS x_min, max(x_max) AS x_max, min(y_min) AS y_min, max(y_max) AS y_max${colors}
      FROM ${level}, ${size} WHERE overflow GROUP BY ALL)`;
    level = `folded_${divisor}`;
  }
  levels.push(`SELECT *, ${divisor} AS divisor FROM ${level}`);
  return plotQuery(ctes, p, levels.join(" UNION ALL BY NAME "), options);
}

function densityColorCounts(grouped: boolean) {
  const colorCounts: Record<string, ReturnType<typeof verbatim>> = {};
  for (let id = 1; id <= colorLimit; id++) {
    const filter = `FILTER (WHERE color_id = ${id})`;
    colorCounts[`color_${id}`] = verbatim(grouped ? `coalesce(sum(n) ${filter}, 0)::BIGINT` : `count(*) ${filter}`);
  }
  return colorCounts;
}

function binCoordinate(axis: string, bins: number) {
  return verbatim(binCoordinateSQL(axis, bins));
}

function positionedCells(cells: SelectQuery, columns: number, rows: number, colors: string[]) {
  return Query.from({ cells }).select("count", "x_min", "x_max", "y_min", "y_max", ...colors, {
    ord: verbatim("NULL::BIGINT"),
    nx: verbatim(`((index % ${columns})+0.5)/${columns}`),
    ny: verbatim(`(floor(index / ${columns})+0.5)/${rows}`),
  });
}

function densityMarks(columns: number, rows: number, color: boolean, snapshot: boolean) {
  const colorCounts = color ? densityColorCounts(false) : {};
  const input = Query.from(color ? "density_input" : "visible");
  const cells = bin2d(
    snapshot ? input.where("large") : input,
    binCoordinate("nx", columns),
    binCoordinate("ny", rows),
    { count: count(), x_min: min("vx"), x_max: max("vx"), y_min: min("vy"), y_max: max("vy"), ...colorCounts },
    columns,
    []
  );
  return positionedCells(cells, columns, rows, Object.keys(colorCounts));
}

// On a linear grid, a domain narrower than the number of bins puts each
// integer in its own bin, including the clamped upper endpoint.
function integerGroupCount(type: string, lo: number, hi: number, bins: number, log: boolean, includeZero: boolean) {
  if (log || !/^U?(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)$/.test(type)) return Infinity;
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) return Infinity;
  const span = includeZero ? Math.max(hi, 0) - Math.min(lo, 0) : hi - lo;
  return span < bins ? hi - lo + 1 : Infinity;
}

function integerDensity(p: PlotInput, ctes: string, axis: "x" | "y", position: { x: string; y: string }) {
  const other = axis === "x" ? "y" : "x";
  const bins = { x: p.columns, y: p.rows };
  // Calculate the continuous axis bin per observation. Defer the integer
  // coordinate and its extrema until there is just one row per occupied cell.
  ctes += `, cells AS (SELECT axis_key AS v${axis}, floor(${binCoordinate(`n${other}`, bins[other])})::INTEGER AS bin,
    axis_key::DOUBLE AS ${axis}_min, axis_key::DOUBLE AS ${axis}_max,
    count(*) AS count, min(v${other}) AS ${other}_min, max(v${other}) AS ${other}_max
    FROM visible GROUP BY axis_key, bin)`;
  const keyBin = `floor(${binCoordinate(position[axis], bins[axis])})::INTEGER`;
  const nx = axis === "x" ? keyBin : "bin";
  const ny = axis === "y" ? keyBin : "bin";
  const marks = `SELECT count, x_min, x_max, y_min, y_max,
    NULL::BIGINT AS ord, ((${nx}) + 0.5) / ${p.columns} AS nx, ((${ny}) + 0.5) / ${p.rows} AS ny FROM cells`;
  return scatterQuery(ctes, p, marks, { separateStats: true });
}

function groupedDensity(p: PlotInput, snapshot: boolean) {
  const input = Query.from("visible");
  const groups = bin2d(
    snapshot ? input.where("group_cells") : input,
    binCoordinate("nx", p.columns),
    binCoordinate("ny", p.rows),
    { n: count(), x_min: min("vx"), x_max: max("vx"), y_min: min("vy"), y_max: max("vy") },
    p.columns,
    ["g"]
  ).select("g");
  let ctes = `, cell_groups AS MATERIALIZED (${groups})`;
  if (snapshot) {
    // Exactly one branch supplies the palette.
    ctes += `, color_weights AS (SELECT g, n FROM cell_groups
      UNION ALL SELECT g, 1 AS n FROM visible WHERE NOT group_cells)`;
  }
  ctes += paletteCTEs("sum(n)", snapshot ? "color_weights" : "cell_groups");
  ctes += `, colored_cells AS (SELECT cell_groups.*, color_id FROM cell_groups
    LEFT JOIN palette ON cell_groups.g IS NOT DISTINCT FROM palette.g)`;
  const colors = densityColorCounts(true);
  const cells = Query.from("colored_cells")
    .select("index", {
      count: verbatim("sum(n)::BIGINT"),
      x_min: min("x_min"),
      x_max: max("x_max"),
      y_min: min("y_min"),
      y_max: max("y_max"),
      ...colors,
    })
    .groupby("index");
  const marks = positionedCells(cells, p.columns, p.rows, Object.keys(colors));
  return { ctes, marks: String(marks) };
}

function scatterMarks(p: PlotInput, ctes: string, mode: "density" | "points" | "snapshot") {
  const marks: string[] = [];
  const grouped = mode === "snapshot" && p.integerGroup ? groupedDensity(p, true) : null;
  if (p.color) {
    // Keep the overview's color identities, including Other, when a rare group fills the viewport.
    const palette = p.viewport?.groups.filter((g) => g !== undefined);
    if (palette?.length) {
      const values = palette.map((g, i) => `(${g === null ? "NULL::VARCHAR" : quoteSqlString(g)}, ${i + 1})`);
      ctes += `, palette(g, color_id) AS (VALUES ${values.join(", ")})`;
    } else {
      ctes += grouped?.ctes ?? paletteCTEs();
    }
    if (mode !== "points")
      ctes += `, density_input AS (
      SELECT visible.*, color_id FROM visible LEFT JOIN palette ON visible.g IS NOT DISTINCT FROM palette.g
      ${grouped ? "WHERE NOT group_cells" : ""})`;
  }
  if (mode !== "density") {
    const ord = p.xKind === "category" ? "ord" : "row_number() OVER () AS ord";
    marks.push(`SELECT ${ord}, nx, ny, vx AS x_min, vy AS y_min, CAST(source_x AS VARCHAR) AS label_x,
      CAST(source_y AS VARCHAR) AS label_y, g::VARCHAR AS g, 0 AS run, 0::DOUBLE AS y0 FROM visible${mode === "snapshot" ? " WHERE NOT large" : ""}`);
  }
  if (mode !== "points") marks.push(String(densityMarks(p.columns, p.rows, p.color, mode === "snapshot")));
  if (grouped) marks.push(grouped.marks);
  const buildQuery = mode === "points" ? plotQuery : scatterQuery;
  return buildQuery(ctes, p, marks.join(" UNION ALL BY NAME "), {
    separateStats: mode !== "snapshot",
    stats: grouped ? " EXCLUDE (group_cells)" : "",
  });
}

function viewportFilter(p: PlotInput) {
  return p.viewport
    ? ` WHERE ${p.valueX} BETWEEN ${p.viewport.x.domain.join(" AND ")}
        AND TRY_CAST(${p.rawY} AS DOUBLE) BETWEEN ${p.viewport.y.domain.join(" AND ")}`
    : "";
}

// Both axes and the palette are fixed by the overview. Stream directly into
// the grid, without buffering the visible rows for statistics or point labels.
async function zoomDensity(query: ChartQuery, p: PlotInput) {
  const ctes = `WITH observations AS (SELECT ${p.valueX} AS vx, TRY_CAST(${p.rawY} AS DOUBLE) AS vy
      ${p.color ? `, ${p.group} AS g` : ""} FROM (${p.source}) s${viewportFilter(p)}),
    visible AS (SELECT observations.*, ${coordinates(p, "vy")} FROM observations)`;
  const plot = scatterMarks(p, ctes, "density");
  const table = await query(plot);
  if (!table.numRows) return null;
  const parts = table.getChild("part").toArray();
  const counts = table.getChild("count").toArray();
  let valid = 0;
  for (let i = 0; i < table.numRows && Number(parts[i]) === 2; i++) valid += Number(counts[i]);
  // A volatile source can shrink between the overview and this query.
  if (valid <= pointBudget) return null;
  return { table, stats: { total: valid, valid, excluded: 0 }, plotQuery: plot };
}

// Read the result view once even for volatile expressions, sampling and saved limits.
// Keep the original axis types until a point or a categorical axis actually needs a label.
function snapshotPlot(p: PlotInput) {
  const categorical = p.xKind === "category";
  const x = categorical ? "cid" : chartValueSQL("source_x", p.xKind === "time" ? "time" : "number");
  const rawX = categorical
    ? `CAST(${p.rawX} AS VARCHAR) AS label_x, row_number() OVER () AS ord`
    : `${p.rawX} AS source_x`;
  // Bound (cell, color) groups using the existing stats pass. Account for NULL
  // and widen before subtraction so signed and unsigned 64-bit extremes are safe.
  const groupCells = p.integerGroup
    ? `, valid > ${pointBudget} AND coalesce(max(g)::HUGEINT - min(g)::HUGEINT + 2, 1)
        <= least(valid // 16, 2000000) // ${p.rows * p.columns} AS group_cells`
    : "";
  const stats = observationStats(
    `(SELECT vx, vy, g, ${p.eligible} AS eligible FROM observations)`,
    categorical,
    groupCells
  );
  // Filter after the source's saved LIMIT and before materializing or binning.
  const ctes = `WITH raw AS MATERIALIZED (SELECT ${rawX}, ${p.rawY} AS source_y, ${p.integerGroup ?? p.group} AS g FROM (${p.source}) s${viewportFilter(p)}),
    ${categorical ? `${categoryIDs},` : ""}
    observations AS NOT MATERIALIZED (SELECT raw.*, ${categorical ? "raw.label_x AS source_x," : ""} ${x} AS vx,
      TRY_CAST(source_y AS DOUBLE) AS vy FROM raw ${categorical ? categoryJoin : ""}),
    stats AS (${stats}),
    visible AS NOT MATERIALIZED (SELECT observations.*, ${coordinates(p, "vy")}, valid > ${pointBudget} AS large
      ${p.integerGroup ? ", group_cells" : ""} FROM observations CROSS JOIN stats WHERE ${p.eligible})`;
  return scatterMarks(p, ctes, "snapshot");
}

// A pass-through shape can still refer to a volatile view or a generated column.
async function readOnlyTable(query: ChartQuery, table: string, resultSQL: string, axes: { x: string; y: string }) {
  const parts = table.split(".");
  const [database, schema, name] = parts.length === 2 ? [parts[0], "main", parts[1]] : parts;
  const x = quoteSqlString(axes.x);
  const y = quoteSqlString(axes.y);
  // Bind the revision-qualified result view without scanning it. A missing view takes
  // the normal restoration path, which also attaches the database before the catalog lookup.
  const check = `SELECT max(c.data_type) FILTER (WHERE c.column_name = ${x}) AS x_type,
      max(c.data_type) FILTER (WHERE c.column_name = ${y}) AS y_type
    FROM duckdb_tables() t JOIN duckdb_databases() d USING (database_oid)
    JOIN duckdb_columns() c USING (database_oid, schema_oid, table_oid)
    WHERE d.readonly AND d.type = 'duckdb' AND t.database_name = ${quoteSqlString(database)}
      AND t.schema_name = ${quoteSqlString(schema)} AND t.table_name = ${quoteSqlString(name)}
      AND t.sql NOT ILIKE '%GENERATED%' AND c.column_name IN (${x}, ${y})
    UNION ALL (SELECT NULL, NULL FROM (${resultSQL}) result_view LIMIT 0)`;
  const catalog = (await query(Query.from(verbatim(`(${check}) AS chart_source`)).select("*"))).get(0);
  if (typeof catalog.x_type !== "string" || typeof catalog.y_type !== "string") return null;
  return {
    source: quoteDottedIdentifier([database, schema, name].join(".")),
    xType: catalog.x_type,
    yType: catalog.y_type,
  };
}

// For these physical types the chart conversion is monotone over the accepted range.
// Filtering both native columns before min/max preserves paired eligibility and lets
// DuckDB use its aggregate and filter pushdown on the original columns.
function axisFilter(field: string, type: string, time: boolean, log: boolean) {
  if (time) {
    if (type !== "TIMESTAMP" || log) return null;
    return `${field} > TIMESTAMP '-infinity' AND ${field} < TIMESTAMP 'infinity'`;
  }
  if (type === "DOUBLE" || type === "FLOAT") {
    return `${field} > ${log ? "0" : `'-Infinity'::${type}`} AND ${field} < 'Infinity'::${type}`;
  }
  if (/^(?:U?(?:TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)|DECIMAL\(\d+,\d+\))$/.test(type)) {
    return log ? `${field} > 0` : `${field} IS NOT NULL`;
  }
  return null;
}

// Bound the number of intermediate (cell, color) groups using the physical column's
// domain, including NULL. An approximate distinct count can miss rare colors.
async function canGroupDensity(
  query: ChartQuery,
  source: string,
  stamp: string,
  p: PlotInput,
  valid: number,
  field: { name: string; type: string }
) {
  // Require at least 32x reduction even with every cell occupied, and cap the hash table.
  const maxColors = Math.floor(Math.min(valid / 32, 2_000_000) / (p.rows * p.columns));
  if (maxColors < 2) return false;
  const type = field.type.toUpperCase();
  if (type === "BOOLEAN") return maxColors >= 3;
  // ENUM type declarations list all labels. A comma inside a label only raises this upper bound.
  if (type.startsWith("ENUM(") && type.endsWith(")")) {
    const separators = field.type.match(/,/g)?.length ?? 0;
    return separators + 2 <= maxColors;
  }
  const column = `s.${identifier(field.name)}`;
  let bound: string;
  if (type === "VARCHAR") {
    // At most 128 ASCII characters per position, plus the empty string and NULL.
    bound = `CASE WHEN NOT info['has_unicode']::BOOLEAN THEN
      CASE info['max_string_length']::BIGINT WHEN 0 THEN 2 WHEN 1 THEN 130 WHEN 2 THEN 16514 END END`;
  } else if (/^U?(TINYINT|SMALLINT|INTEGER|BIGINT)$/.test(type)) {
    bound = `try_cast(info['max'] AS HUGEINT) - try_cast(info['min'] AS HUGEINT) + 2`;
  } else {
    return false;
  }
  const sql = `(${stamp}SELECT (${bound})::DOUBLE AS color_bound
    FROM (SELECT stats(${column}) AS info FROM ${source} s LIMIT 1) metadata) AS scatter_color_domain`;
  const metadata = (await query(Query.from(verbatim(sql)).select("*"))).get(0);
  return metadata?.color_bound != null && Number(metadata.color_bound) <= maxColors;
}

export type ScatterTable = string | { table: string; sql: string };

export async function scatterPlot(
  query: ChartQuery,
  p: PlotInput,
  table: ScatterTable | undefined,
  stamp: string,
  axes: { x: string; y: string },
  colorField?: { name: string; type: string }
) {
  if (p.viewport?.density) {
    const result = await zoomDensity(query, p);
    if (result) return result;
  }
  const tableName = typeof table === "string" ? table : table?.table;
  const physical =
    tableName && p.xKind !== "category" && !p.viewport ? await readOnlyTable(query, tableName, p.source, axes) : null;
  if (!physical) {
    const plot = snapshotPlot(p);
    const table = await query(plot);
    return { table, stats: table.get(0), plotQuery: plot };
  }

  // Pin the verified table for both reads, including if the shape's result view is replaced.
  const source = typeof table === "object" ? `(${table.sql})` : physical.source;
  const xFilter = axisFilter(p.rawX, physical.xType, p.xKind === "time", p.xLog);
  const yFilter = axisFilter(p.rawY, physical.yType, false, p.yLog);
  const nativeFilter = xFilter && yFilter ? `${xFilter} AND ${yFilter}` : null;
  const xy = `${p.valueX} AS vx, TRY_CAST(${p.rawY} AS DOUBLE) AS vy`;
  const observations = `(SELECT vx, vy, ${p.eligible} AS eligible FROM (SELECT ${xy} FROM ${source} s))`;
  const xKind = p.xKind === "time" ? "time" : "number";
  const statsSQL = nativeFilter
    ? `SELECT *, total - valid AS excluded FROM (SELECT (SELECT count(*) FROM ${source}) AS total, count(*) AS valid,
        ${chartValueSQL(`min(${p.rawX})`, xKind)} AS xmin, ${chartValueSQL(`max(${p.rawX})`, xKind)} AS xmax,
        ${chartValueSQL(`min(${p.rawY})`, "number")} AS ymin, ${chartValueSQL(`max(${p.rawY})`, "number")} AS ymax,
        0 AS category_count FROM ${source} s WHERE ${nativeFilter}) summarized`
    : observationStats(observations, false);
  const bounds = Query.from(verbatim(`(${stamp}${statsSQL}) AS scatter_bounds`)).select("*", { part: verbatim("0") });
  const summary = await query(bounds);
  const stats = summary.get(0);
  if (!Number(stats.valid)) return { table: summary, stats, plotQuery: bounds };
  const mode = Number(stats.valid) > pointBudget ? "density" : "points";
  // Values here come only from the finite DuckDB aggregate results.
  const limit = (key: string) => {
    const value = Number(stats[key]);
    if (!Number.isFinite(value)) throw new Error(`Invalid scatter bound ${key}.`);
    return `(${value}::DOUBLE)`;
  };
  const position = axisCoordinates(p, "vy", {
    xmin: limit("xmin"),
    xmax: limit("xmax"),
    ymin: limit("ymin"),
    ymax: limit("ymax"),
  });
  let integerAxis: "x" | "y" | undefined;
  if (mode === "density" && !p.color && nativeFilter) {
    const xValues = integerGroupCount(physical.xType, Number(stats.xmin), Number(stats.xmax), p.columns, p.xLog, false);
    const yValues = integerGroupCount(
      physical.yType,
      Number(stats.ymin),
      Number(stats.ymax),
      p.rows,
      p.yLog,
      p.includeZero
    );
    const xCells = xValues * p.rows;
    const yCells = yValues * p.columns;
    if (Math.min(xCells, yCells) * 32 <= Number(stats.valid)) integerAxis = xCells <= yCells ? "x" : "y";
  }
  const key = integerAxis ? `, ${integerAxis === "x" ? p.rawX : p.rawY} AS axis_key` : "";
  const labels = mode === "points" ? `, ${p.rawX} AS source_x, ${p.rawY} AS source_y` : "";
  const group = p.color || mode === "points" ? `, ${p.group} AS g` : "";
  const ctes = `${stamp}WITH observations AS (SELECT ${xy}${labels}${group}${key} FROM ${source} s
      ${nativeFilter ? `WHERE ${nativeFilter}` : ""}),
    visible AS (SELECT observations.*, ${position.x} AS nx, ${position.y} AS ny FROM observations${nativeFilter ? "" : ` WHERE ${p.eligible}`})`;
  let plot: Query;
  if (integerAxis) {
    plot = integerDensity(p, ctes, integerAxis, position);
  } else if (
    mode === "density" &&
    colorField &&
    (await canGroupDensity(query, physical.source, stamp, p, Number(stats.valid), colorField))
  ) {
    const grouped = groupedDensity(p, false);
    plot = scatterQuery(ctes + grouped.ctes, p, grouped.marks, { separateStats: true });
  } else {
    plot = scatterMarks(p, ctes, mode);
  }
  return { table: await query(plot), stats, plotQuery: plot };
}
