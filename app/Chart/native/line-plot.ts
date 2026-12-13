import { pointBudget } from "./planner.ts";
import {
  categoryIDs,
  categoryJoin,
  coordinates,
  observationStats,
  paletteCTEs,
  plotQuery,
  type PlotInput,
} from "./plot-query.ts";

export function linePlot(p: PlotInput) {
  const categorical = p.xKind === "category";
  const inWindow = p.viewport && `vx BETWEEN ${p.viewport.x.domain.join(" AND ")}`;
  const windowCount = inWindow ? `, count(*) FILTER (WHERE eligible AND ${inWindow}) AS in_window` : "";
  const large = inWindow ? `(in_window > ${pointBudget} OR NOT (${inWindow}))` : `valid > ${pointBudget}`;
  const ctes = `WITH raw AS MATERIALIZED (
    SELECT row_number() OVER () AS ord, ${categorical ? `CAST(${p.rawX} AS VARCHAR)` : p.rawX} AS label_x,
      ${p.rawY} AS label_y, ${categorical ? "" : `${p.valueX} AS vx,`}
      TRY_CAST(${p.rawY} AS DOUBLE) AS vy, ${p.group} AS g FROM (${p.source}) s),
    ${categorical ? `${categoryIDs},` : ""}
    positioned AS (SELECT raw.* ${categorical ? ", cid AS vx" : ""} FROM raw ${categorical ? categoryJoin : ""}),
    observations AS (SELECT *, ${p.eligible} AS eligible FROM positioned),
    runs AS (SELECT *, sum(CASE WHEN eligible THEN 0 ELSE 1 END) OVER path AS run,
      lag(CASE WHEN eligible THEN vx END) OVER path AS previous_x
      FROM observations WINDOW path AS (${p.color ? "PARTITION BY g " : ""}ORDER BY ord)),
    stats AS (${observationStats("observations", categorical, windowCount)}),
    visible AS (SELECT runs.*, ${coordinates(p, "vy")}, ${large} AS large
      FROM runs CROSS JOIN stats WHERE eligible)${p.color ? paletteCTEs() : ""}`;
  // M4 bins by display X and preserves source order within each color and null-separated run.
  // Order equal extrema by source ordinal: earliest minimum and latest maximum.
  // Keep the last point before and the first after the window to draw crossing segments.
  const bin = `floor(nx*${Math.max(1, Math.floor(p.width))})`;
  const column = p.viewport
    ? `CASE WHEN nx < 0 THEN -1 WHEN nx > 1 THEN ${Math.ceil(p.width) + 1} ELSE ${bin} END`
    : bin;
  const extrema = `SELECT unnest([min(ord), max(ord), arg_min(ord, (vy, ord)), arg_max(ord, (vy, ord))])
    FROM large_line GROUP BY (${column})::INTEGER, g, run`;
  const fields =
    "ord, nx, ny, CAST(label_x AS VARCHAR) AS label_x, CAST(label_y AS VARCHAR) AS label_y, g, run, 0::DOUBLE AS y0";
  const marks = `SELECT ${fields} FROM visible WHERE NOT large
    UNION ALL SELECT ${fields} FROM large_line WHERE ord IN (${extrema})`;
  // Check each connected path before M4 reduction can hide a change in direction.
  // Masking gaps inside lag lets both windows share one sort without comparing across runs.
  const stats = `, EXISTS (SELECT 1 FROM visible GROUP BY g, run
    HAVING bool_or(vx > previous_x) AND bool_or(vx < previous_x)) AS line_backtracks`;
  return plotQuery(`${ctes}, large_line AS (SELECT * FROM visible WHERE large)`, p, marks, { stats });
}
