import { Query, column, m4, verbatim } from "@uwdata/mosaic-sql";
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
  const ctes = `WITH raw AS MATERIALIZED (
    SELECT row_number() OVER () AS ord, CAST(${p.rawX} AS VARCHAR) AS label_x,
      CAST(${p.rawY} AS VARCHAR) AS label_y, ${categorical ? "" : `${p.valueX} AS vx,`}
      TRY_CAST(${p.rawY} AS DOUBLE) AS vy, ${p.group} AS g FROM (${p.source}) s),
    ${categorical ? `${categoryIDs},` : ""}
    positioned AS (SELECT raw.* ${categorical ? ", cid AS vx" : ""} FROM raw ${categorical ? categoryJoin : ""}),
    observations AS (SELECT *, ${p.eligible} AS eligible FROM positioned),
    runs AS (SELECT *, sum(CASE WHEN eligible THEN 0 ELSE 1 END) OVER (PARTITION BY g ORDER BY ord) AS run FROM observations),
    stats AS (${observationStats("observations", categorical)}),
    visible AS (SELECT runs.*, ${coordinates(p, "vy")}, valid > ${pointBudget} AS large
      FROM runs CROSS JOIN stats WHERE eligible)${p.color ? paletteCTEs() : ""}`;
  // M4 bins by display X and preserves source order within each color and null-separated run.
  const bin = verbatim(`nx*${Math.max(1, Math.floor(p.width))}`);
  const extrema = Query.from({ extrema: m4("large_line", bin, "ord", "vy", [column("g"), column("run")]) }).select(
    "ord"
  );
  const fields = "ord, nx, ny, label_x, label_y, g, run, 0::DOUBLE AS y0";
  const marks = `SELECT ${fields} FROM visible WHERE NOT large
    UNION ALL SELECT ${fields} FROM large_line WHERE ord IN (${extrema})`;
  // Check each connected path before M4 reduction can hide a change in direction.
  const stats = `, EXISTS (SELECT 1 FROM (
    SELECT g, run, vx, lag(vx) OVER (PARTITION BY g, run ORDER BY ord) AS previous_x FROM visible
    ) steps GROUP BY g, run HAVING bool_or(vx > previous_x) AND bool_or(vx < previous_x)) AS line_backtracks`;
  return plotQuery(`${ctes}, large_line AS (SELECT * FROM visible WHERE large)`, p, marks, { stats });
}
