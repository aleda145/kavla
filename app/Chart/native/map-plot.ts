import { mercatorLimit, metersPerDegree, type HexWindow } from "./hex-grid.ts";
import { pointBudget } from "./planner.ts";
import { coordinates, observationStats, plotQuery, type PlotInput } from "./plot-query.ts";
import { scatterMarks } from "./scatter-plot.ts";

export function mapPlot(
  p: PlotInput,
  hexagons: boolean,
  radius: number | undefined,
  autoRadius: boolean,
  window?: HexWindow
) {
  const metricHexagons = hexagons && (radius !== undefined || autoRadius);
  // Fit a 2:1 geographic extent with room around the outermost points. Keep it
  // inside the world so the same normalized domains also exclude invalid rows in selection SQL.
  const boundsSQL = `SELECT * REPLACE (west AS xmin, west + 2 * span AS xmax, south AS ymin, south + span AS ymax) FROM (
        SELECT *, greatest(-180, least(180-2*span, (xmin+xmax)/2 - span)) AS west,
          greatest(-90, least(90-span, (ymin+ymax-span)/2)) AS south FROM (
          SELECT *, least(180, 1.1 * greatest((xmax-xmin)/2, ymax-ymin, 0.02)) AS span FROM extent))`;
  const mercatorY = (lat: string) =>
    `degrees(asinh(tan(radians(greatest(-${mercatorLimit}, least(${mercatorLimit}, ${lat}))))))`;
  // One projected degree has the same length along X and Y in Mercator space.
  const latitude = `greatest(-${mercatorLimit}, least(${mercatorLimit}, (ymin+ymax)/2))`;
  const metersPerProjectedDegree = `(${metersPerDegree} * cos(radians(${latitude})))`;
  const radiusSQL =
    radius ?? `greatest(1, round((xmax-xmin) * ${metersPerProjectedDegree} / ${p.columns * Math.sqrt(3)}))`;
  const gridBounds = metricHexagons
    ? `SELECT *, hex_radius_m * ${Math.sqrt(3)} / ${metersPerProjectedDegree} AS hex_width,
         (xmin+xmax)/2 AS origin_lon, ${mercatorY(latitude)} AS origin_y
       FROM (SELECT *, CAST(${radiusSQL} AS DOUBLE) AS hex_radius_m FROM (${boundsSQL}))`
    : boundsSQL;
  // Keep the full extent and grid origin. Fetch contributors beyond the window
  // so even its outer cells count every row, then trim by cell center below.
  let observationsFilter = "";
  let centersFilter = "";
  if (metricHexagons && window) {
    const { west, east, south, north } = window;
    if (![west, east, south, north].every(Number.isFinite) || east <= west || north <= south)
      throw new Error("Invalid hexagon map extent.");
    observationsFilter = `AND vx BETWEEN ${west} - 2*hex_width AND ${east} + 2*hex_width
      AND greatest(-${mercatorLimit}, least(${mercatorLimit}, vy)) BETWEEN ${south} - 2*hex_width AND ${north} + 2*hex_width`;
    centersFilter = `WHERE origin_lon + cx*hex_width BETWEEN ${west} - hex_width AND ${east} + hex_width
      AND origin_y + cy*${Math.sqrt(3)}*hex_width BETWEEN ${mercatorY(String(south))} - hex_width AND ${mercatorY(String(north))} + hex_width`;
  }
  const ctes = `WITH observations AS MATERIALIZED (
      SELECT ${p.rawX} AS source_x, ${p.rawY} AS source_y, ${p.group} AS g,
        ${p.valueX} AS vx, TRY_CAST(${p.rawY} AS DOUBLE) AS vy FROM (${p.source}) s),
    extent AS (${observationStats(`(SELECT vx, vy, ${p.eligible} AS eligible FROM observations)`, false)}),
    stats AS (${gridBounds}),
    visible AS (SELECT observations.*, ${coordinates(p, "vy")}, valid > ${pointBudget} AS large
      ${metricHexagons ? ", hex_width, origin_lon, origin_y" : ""}
      FROM observations CROSS JOIN stats WHERE ${p.eligible} ${observationsFilter})`;
  if (!hexagons) return scatterMarks(p, ctes, "snapshot");

  // A pointy-top hex grid is the union of two staggered rectangular lattices.
  // Previous documents can specify a grid in degrees. Meter radii use the
  // same Mercator lattice for assigning observations and drawing each footprint.
  const root3 = Math.sqrt(3);
  const gridCoordinates = metricHexagons
    ? `SELECT (vx-origin_lon)/hex_width AS u, (${mercatorY("vy")}-origin_y)/hex_width AS v FROM visible`
    : `SELECT nx*${p.columns} AS u, ny*${p.columns}/2 AS v FROM visible`;
  const centers = metricHexagons
    ? `SELECT (origin_lon + cx*hex_width - xmin)/(xmax-xmin) AS nx,
         (degrees(atan(sinh(radians(origin_y + cy*${root3}*hex_width)))) - ymin)/(ymax-ymin) AS ny,
         count, 0 AS ord FROM cells CROSS JOIN stats ${centersFilter}`
    : `SELECT cx/${p.columns} AS nx, cy*${root3 * 2}/${p.columns} AS ny, count, 0 AS ord FROM cells`;
  const marksSQL = `WITH coordinates AS (${gridCoordinates}),
    candidates AS (SELECT *, round(u) AS even_x, round(v/${root3}) AS even_y,
      round(u-0.5)+0.5 AS odd_x, round(v/${root3}-0.5)+0.5 AS odd_y FROM coordinates),
    nearest AS (SELECT *, pow(u-even_x, 2) + pow(v-even_y*${root3}, 2)
      <= pow(u-odd_x, 2) + pow(v-odd_y*${root3}, 2) AS use_even
      FROM candidates),
    cells AS (SELECT if(use_even,even_x,odd_x) AS cx, if(use_even,even_y,odd_y) AS cy, count(*) AS count
      FROM nearest GROUP BY cx, cy)
    ${centers}`;
  return plotQuery(ctes, p, marksSQL, {});
}
