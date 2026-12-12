import type { BarAggregation } from "../chart-shape-types.ts";
import { categoryIDs, categoryJoin, coordinates, paletteCTEs, plotQuery, type PlotInput } from "./plot-query.ts";

export const maxBars = 10_000;

export function barPlot(p: PlotInput, aggregation: BarAggregation, stacked: boolean, nativeMeasure: boolean) {
  const countRows = aggregation === "count";
  const aggregated = countRows || aggregation === "sum" || aggregation === "average";
  const labelX = `CAST(${p.rawX} AS VARCHAR)`;
  let raw = `SELECT row_number() OVER () AS ord, ${labelX} AS label_x,
    CAST(${p.rawY} AS VARCHAR) AS label_y, TRY_CAST(${p.rawY} AS DOUBLE) AS vy,
    ${p.group} AS g FROM (${p.source}) s`;
  let observations = "SELECT * FROM positioned";
  let total = "(SELECT count(*) FROM raw)";
  let excluded = `(SELECT count(*) FROM positioned WHERE NOT coalesce(${p.eligible}, false))`;
  if (aggregation === "first") {
    observations += " QUALIFY row_number() OVER (PARTITION BY vx, g ORDER BY ord) = 1";
  } else if (aggregated) {
    // Sum numeric columns in their source type so integer and decimal totals keep their precision.
    const measure = nativeMeasure ? p.rawY : `TRY_CAST(${p.rawY} AS DOUBLE)`;
    const values = countRows ? "" : `, ${measure} AS measure, TRY_CAST(${p.rawY} AS DOUBLE) AS vy`;
    const finite = "FILTER (WHERE isfinite(vy))";
    const aggregate = countRows ? "count(*)" : `${aggregation === "sum" ? "sum" : "avg"}(measure) ${finite}`;
    // Reduce to one row per bar before assigning category IDs. Keep the first ordinal
    // and the input count even for groups where every measure was excluded.
    raw = `SELECT category_key::VARCHAR AS label_x, color_key::VARCHAR AS g, min(ord) AS ord,
      count(*) AS input_rows, ${aggregate} AS bar_value, count(*) ${countRows ? "" : finite} AS contributors
      FROM (SELECT row_number() OVER () AS ord, ${p.integerX ? p.rawX : labelX} AS category_key,
        ${p.integerGroup ?? p.group} AS color_key${values}
        FROM (${p.source}) s) base GROUP BY category_key, color_key`;
    observations = "SELECT *, bar_value::DOUBLE AS vy, bar_value::VARCHAR AS label_y FROM positioned";
    total = "coalesce(sum(input_rows), 0)::BIGINT";
    excluded = countRows ? "0::BIGINT" : "coalesce(sum(input_rows - contributors), 0)::BIGINT";
  }
  const repeatedKeys =
    aggregation === "none" ? "EXISTS (SELECT 1 FROM positioned GROUP BY vx, g HAVING count(*) > 1)" : "false";
  // With aggregation, each eligible observation is already one bar or stack segment.
  const overflow =
    aggregation === "none"
      ? `(SELECT count(*) > ${maxBars} FROM (SELECT vx, g FROM plotted WHERE eligible GROUP BY vx, g LIMIT ${maxBars + 1}))`
      : `valid > ${maxBars}`;
  const baseline = stacked
    ? `coalesce(sum(vy) FILTER (WHERE isfinite(vy)) OVER (
    PARTITION BY vx, (vy >= 0) ORDER BY g NULLS FIRST ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)`
    : "0::DOUBLE";
  const ctes = `WITH raw AS MATERIALIZED (${raw}),
    ${categoryIDs},
    positioned AS (SELECT raw.*, cid AS vx FROM raw ${categoryJoin}),
    observations AS (${observations}),
    baselines AS (SELECT *, ${baseline} AS y0 FROM observations),
    plotted AS (SELECT *, vy + y0 AS yt, ${p.eligible} AS eligible FROM baselines),
    stats AS (SELECT ${repeatedKeys} AS repeated_bar_keys, ${total} AS total,
      count(*) FILTER (WHERE eligible) AS valid, ${overflow} AS bar_overflow,
      min(least(yt, ${stacked ? "y0" : "yt"})) FILTER (WHERE eligible) AS ymin,
      max(greatest(yt, ${stacked ? "y0" : "yt"})) FILTER (WHERE eligible) AS ymax,
      (SELECT count(*) FROM category_ids) AS category_count,
      ${excluded} AS excluded FROM plotted),
    visible AS (SELECT plotted.*, ${coordinates(p, "yt")} FROM plotted CROSS JOIN stats
      WHERE eligible AND NOT repeated_bar_keys AND NOT bar_overflow)${p.color ? paletteCTEs(aggregated ? "sum(contributors)" : "count(*)") : ""}`;
  const categoryFilter = `CROSS JOIN stats WHERE NOT bar_overflow AND NOT repeated_bar_keys
    AND cid % greatest(1, ceil(category_count / ${Math.max(2, Math.floor(p.width / 90))})::BIGINT) = 0`;
  const marks = `SELECT ord, nx, ny, label_x, label_y, g, 0 AS run, y0${aggregated ? ", contributors" : ""} FROM visible`;
  return plotQuery(ctes, p, marks, { categoryFilter });
}
